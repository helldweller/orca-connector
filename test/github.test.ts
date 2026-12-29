import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { githubSettings, lookupGitHubUser, type GitHubSettings } from '../src/github/client.js'
import { ComputersPage } from '../src/github/page.js'
import { GitHubStore, GitHubTokens, MAX_COMPUTERS, MEMBERSHIP_INTERVAL, RETRY_INTERVAL } from '../src/github/store.js'
import { createConnectorServer } from '../src/host/server.js'
import { SlackBot } from '../src/slack/bot.js'
import { SlackConnect } from '../src/slack/connect.js'
import { TokenFile } from '../src/slack/setup.js'
import { SlackStore } from '../src/store/slack-store.js'
import { Store } from '../src/store/store.js'
import { FakeGitHub, GITHUB_ID, GITHUB_ORG, GITHUB_ORIGIN, GITHUB_SECRET } from './fake-github.js'
import { APP, BOT, FakeSlack, TEAM } from './fake-slack.js'
import { startServer } from './harness.js'
import { TOKENS, until } from './slack-harness.js'

const MAIN = fileURLToPath(new URL('../src/cli/main.js', import.meta.url))
const exec = promisify(execFile)
const SETUP: GitHubSettings = { origin: GITHUB_ORIGIN, clientId: GITHUB_ID, clientSecret: GITHUB_SECRET, orgs: [GITHUB_ORG] }

function csrf(html: string): string {
  const found = /name="csrf" value="([^"]+)"/.exec(html)?.[1]
  assert.ok(found)
  return found
}

function issued(html: string): string {
  const found = /<code>(oc_[\w-]+)<\/code>/.exec(html)?.[1]
  assert.ok(found)
  return found
}

function confirm(html: string): string {
  const found = /name="confirm" value="([^"]+)"/.exec(html)?.[1]
  assert.ok(found)
  return found
}

class Browser {
  readonly cookies = new Map<string, string>()
  private policy = ''
  constructor(private readonly origin: string, private readonly publicOrigin: string) {}

  async visit(path: string | URL = '/computers', init: RequestInit = {}) {
    const url = new URL(path, this.publicOrigin)
    const headers = new Headers(init.headers)
    if (this.cookies.size) headers.set('cookie', [...this.cookies].map(([key, value]) => `${key}=${value}`).join('; '))
    const response = await fetch(this.origin + url.pathname + url.search, { ...init, headers, redirect: 'manual' })
    for (const header of response.headers.getSetCookie()) {
      const piece = header.split(';')[0]!
      const index = piece.indexOf('=')
      const [key, value] = [piece.slice(0, index), piece.slice(index + 1)]
      if (value) this.cookies.set(key, value)
      else this.cookies.delete(key)
    }
    this.policy = response.headers.get('referrer-policy') ?? ''
    return { status: response.status, html: await response.text(), headers: response.headers }
  }

  /** What a browser says of a form on the last page, by that page's policy (Fetch, "append a request Origin header"). */
  get formOrigin(): string {
    return this.policy === 'no-referrer' ? 'null' : this.publicOrigin
  }

  post(fields: Record<string, string | number>, origin = this.formOrigin) {
    return this.visit('/computers', {
      method: 'POST',
      headers: { origin },
      body: new URLSearchParams(Object.entries(fields).map(([key, value]): [string, string] => [key, String(value)]))
    })
  }

  async begin() {
    let { html } = await this.visit()
    if (html.includes('value="sign-out"')) {
      assert.equal((await this.post({ action: 'sign-out', csrf: csrf(html) })).status, 303)
      html = (await this.visit()).html
    }
    return this.post({ action: 'sign-in', csrf: csrf(html) })
  }
}

async function setup(
  t: TestContext, settings: GitHubSettings = SETUP, before?: (path: string) => void,
  makeConnect?: (store: Store, path: string) => SlackConnect
) {
  const dir = mkdtempSync(join(tmpdir(), 'orca-connector-github-'))
  const path = join(dir, 'connector.db')
  const tokenPath = path + '.github.json'
  before?.(path)
  const store = new Store(path)
  const accounts = new GitHubStore(store)
  const github = await new FakeGitHub().start()
  const logs: string[] = []
  let time = Date.now()
  const now = () => time
  const log = (event: string, facts: object) => { logs.push(JSON.stringify({ event, ...facts })) }
  const computersPage = new ComputersPage(store, new GitHubTokens(tokenPath), settings, log, now, github.fetch)
  const { server, stop } = createConnectorServer({
    store, publicUrl: () => settings.origin, log, computersPage, connect: makeConnect?.(store, path), now, tickMs: 5, holdMs: 2000
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  t.after(async () => {
    server.closeAllConnections()
    await Promise.all([stop(), computersPage.stop(), github.stop()])
    store.close()
    rmSync(dir, { recursive: true })
  })
  const browser = () => new Browser(origin, settings.origin)
  const signIn = async (viewer: Browser, person: ReturnType<FakeGitHub['add']>) => {
    const start = await viewer.begin()
    assert.equal(start.status, 303)
    return viewer.visit(github.approve(start.headers.get('location')!, person))
  }
  const newComputer = async (viewer: Browser, name = 'laptop') => {
    const { html } = await viewer.visit()
    return viewer.post({ action: 'add', csrf: csrf(html), name })
  }
  const orca = async (token: string, route = 'hello', body: object = { v: 1, orcaVersion: '1.4.0' }) =>
    fetch(`${origin}/v1/connector/${route}`, {
      method: route === 'hello' ? 'PUT' : 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify(body)
    })
  const hourly = async (hours: number) => {
    for (let hour = 0; hour < hours; hour++) {
      time += RETRY_INTERVAL
      await computersPage.upkeep()
    }
  }
  const logged = (event: string) =>
    logs.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line.event === event)
  return {
    accounts, browser, computersPage, github, hourly, logged, logs, newComputer, orca, path, signIn, store, tokenPath, now,
    advance: (ms: number) => { time += ms }
  }
}

test('GitHub pages are 404 by default and CLI tokens still work', async (t) => {
  const server = await startServer(t)
  for (const path of ['/computers', '/github/oauth/callback?state=test']) {
    const response = await fetch(server.origin + path)
    assert.equal(response.status, 404)
    assert.equal(await response.text(), '')
  }
  assert.equal(server.store.authenticate(server.token), 1)
  assert.equal(githubSettings(undefined, undefined, GITHUB_ORIGIN, {}), undefined)
})

test('serve rejects partial OAuth setup, an insecure public URL and secrets as arguments', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-connector-github-config-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('ORCA_CONNECTOR_')))
  const serve = (github: Record<string, string>, ...args: string[]) =>
    exec(process.execPath, [MAIN, 'serve', '--port', '0', '--db', join(dir, 'db'), ...args],
      { env: { ...env, ...github }, timeout: 5000 })
  const id = { ORCA_CONNECTOR_GITHUB_CLIENT_ID: GITHUB_ID }
  const secret = { ORCA_CONNECTOR_GITHUB_CLIENT_SECRET: GITHUB_SECRET }
  const org = { ORCA_CONNECTOR_GITHUB_ORGS: GITHUB_ORG }
  await assert.rejects(serve(id), /needs a client ID, a client secret and at least one organization/)
  await assert.rejects(serve({ ...id, ...secret }), /at least one organization/)
  await assert.rejects(serve({ ...id, ...org }), /a client secret/)
  await assert.rejects(serve({ ...id, ...secret, ...org }), /needs --public-url/)
  await assert.rejects(serve({ ...id, ...secret, ...org }, '--public-url', 'http://example.com'), /localhost/)
  await assert.rejects(serve({}, '--github-client-secret', GITHUB_SECRET), /Unknown option/)
  const file = join(dir, 'client-secret')
  writeFileSync(file, GITHUB_SECRET + '\n')
  assert.deepEqual(githubSettings(GITHUB_ID, ['Example-Org', 'example-other'], 'http://localhost:8787', {
    ORCA_CONNECTOR_GITHUB_CLIENT_SECRET_FILE: file
  }), { ...SETUP, origin: 'http://localhost:8787', orgs: [GITHUB_ORG, 'example-other'] })
})

test('GitHub distinguishes wrong organization, pending invitation, and app approval', async (t) => {
  const app = await setup(t)
  const cases = [
    [app.github.add(10, 'wrong-org', 'active', 'example-other'), /need an active membership/],
    [app.github.add(11, 'invited', 'pending'), /membership is pending/],
    [app.github.add(12, 'unapproved', 'approval'), /has not approved this GitHub OAuth app/],
    [app.github.add(13, 'hidden', 'hidden'), /has not approved this GitHub OAuth app/],
    [app.github.add(14, 'needs-sso', 'sso'), /requires organization single sign-on/],
    [app.github.add(16, 'accountant', 'billing'), /another role there, such as billing manager/]
  ] as const
  for (const [person, message] of cases) {
    const page = await app.signIn(app.browser(), person)
    assert.equal(page.status, 403)
    assert.match(page.html, message)
    assert.equal(app.accounts.member(person.id), undefined)
  }
  assert.match(app.logs.join('\n'), /"githubId":12,"login":"unapproved","reason":"approval"/)
})

test('one active membership is enough when multiple organizations are allowed', async (t) => {
  const app = await setup(t, { ...SETUP, orgs: [GITHUB_ORG, 'example-other'] })
  const person = app.github.add(15, 'member', 'active', 'example-other')
  person.orgs.set(GITHUB_ORG, 'approval')
  assert.equal((await app.signIn(app.browser(), person)).status, 303)
})

test('OAuth rejects state and PKCE mismatches, replay and callbacks in another browser', async (t) => {
  const app = await setup(t)
  const person = app.github.add(10, 'member')
  const browser = app.browser()
  const begin = async () => (await browser.begin()).headers.get('location')!
  const wrongState = app.github.approve(await begin(), person)
  wrongState.searchParams.set('state', 'a'.repeat(43))
  assert.match((await browser.visit(wrongState)).html, /different browser/)
  assert.equal(app.github.calls.length, 0)
  const otherBrowser = app.github.approve(await begin(), person)
  assert.equal((await app.browser().visit(otherBrowser)).status, 403)
  assert.equal(app.github.calls.length, 0)
  assert.equal((await browser.visit(otherBrowser)).status, 303)
  assert.equal((await browser.visit(otherBrowser)).status, 403)
  const wrongChallenge = app.github.approve(await begin(), person, 'a'.repeat(43))
  assert.match((await browser.visit(wrongChallenge)).html, /rejected the sign-in code/)
  const reused = app.github.approve(await begin(), person)
  reused.searchParams.set('code', otherBrowser.searchParams.get('code')!)
  assert.match((await browser.visit(reused)).html, /rejected the sign-in code/)
  const expired = app.github.approve(await begin(), person)
  app.advance(10 * 60_000)
  assert.match((await browser.visit(expired)).html, /expired/)
  assert.doesNotMatch(app.logs.join('\n'), /gho_example|example-secret|code_verifier/)
})

test('a late callback from an older tab leaves the current sign-in cookie intact', async (t) => {
  const app = await setup(t)
  const user = app.github.add(10, 'member')
  const browser = app.browser()
  const older = app.github.approve((await browser.begin()).headers.get('location')!, user)
  const current = app.github.approve((await browser.begin()).headers.get('location')!, user)
  assert.equal((await browser.visit(older)).status, 403)
  assert.equal(app.github.calls.length, 0)
  assert.equal((await browser.visit(current)).status, 303)
})

test('browser forms require CSRF and same Origin, with distinct browser and Orca credentials', async (t) => {
  const app = await setup(t)
  const browser = app.browser()
  const person = app.github.add(10, 'member')
  const pre = csrf((await browser.visit()).html)
  assert.equal((await browser.post({ action: 'sign-in', csrf: 'a'.repeat(43) })).status, 403)
  assert.equal((await browser.post({ action: 'sign-in', csrf: pre }, 'https://other.example.com')).status, 403)
  // From a sandboxed or no-referrer page of anyone's.
  assert.equal((await browser.post({ action: 'sign-in', csrf: pre }, 'null')).status, 403)
  assert.equal(browser.formOrigin, GITHUB_ORIGIN)
  const signedIn = await app.signIn(browser, person)
  assert.equal(signedIn.headers.get('location'), '/computers')
  assert.match(signedIn.headers.getSetCookie().join('\n'), /__Host-orca_session=.*HttpOnly; SameSite=Lax; Secure/)
  assert.match(signedIn.headers.get('content-security-policy')!, /default-src 'none'.*frame-ancestors 'none'/)
  assert.equal(signedIn.headers.get('referrer-policy'), 'strict-origin')
  assert.equal(signedIn.headers.get('cache-control'), 'no-store')
  assert.equal(signedIn.headers.get('x-frame-options'), 'DENY')
  const cookie = browser.cookies.get('__Host-orca_session')!
  const page = await browser.visit()
  const fields = { action: 'add', csrf: csrf(page.html), name: 'desk' }
  assert.equal((await browser.post(fields, 'https://other.example.com')).status, 403)
  assert.equal((await browser.post({ ...fields, csrf: 'a'.repeat(43) })).status, 403)
  assert.equal((await browser.visit('/computers', {
    method: 'POST', body: new URLSearchParams({ ...fields })
  })).status, 403)
  assert.equal((await browser.visit('/v1/connector/hello', { method: 'PUT', body: '{}' })).status, 401)
  const token = issued((await browser.post(fields)).html)
  assert.equal((await app.browser().visit('/computers', { headers: { authorization: `Bearer ${token}` } })).status, 401)
  assert.equal((await browser.post({ action: 'sign-out', csrf: fields.csrf })).status, 303)
  const replay = app.browser()
  replay.cookies.set('__Host-orca_session', cookie)
  assert.match((await replay.visit()).html, /Sign in with GitHub/)
  assert.equal((await app.signIn(browser, person)).status, 303)
  app.advance(8 * 60 * 60_000)
  assert.match((await browser.visit()).html, /Sign in with GitHub/)
})

test('localhost uses Lax HttpOnly cookies without Secure', async (t) => {
  const app = await setup(t, { ...SETUP, origin: 'http://localhost:8787' })
  const signedIn = await app.signIn(app.browser(), app.github.add(10, 'member'))
  assert.match(signedIn.headers.getSetCookie().join('\n'), /orca_session=.*HttpOnly; SameSite=Lax/)
  assert.doesNotMatch(signedIn.headers.getSetCookie().join('\n'), /Secure|__Host-/)
})

test('computers and Slack names belong to numeric IDs and hostile labels are escaped', async (t) => {
  const app = await setup(t)
  const first = app.github.add(10, 'first')
  const owner = app.browser()
  assert.equal((await app.signIn(owner, first)).status, 303)
  const hostileComputer = 'desk "<tag>'
  assert.equal((await app.newComputer(owner, hostileComputer)).status, 400)
  const token = issued((await app.newComputer(owner)).html)
  const botId = 'bot" autofocus="bad'
  const id = app.accounts.computers(first.id)[0]!.id
  app.store.addBot(botId, app.accounts.computers(first.id)[0]!.storeName, 'U0OWNER')
  const seen = await app.orca(token, 'hello', {
    v: 1, orcaVersion: '1.4.0', hostName: '<script>example()</script>',
    bots: [{ id: botId, name: 'Бот <img onerror=bad>', agent: 'example', members: [] }]
  })
  assert.equal(seen.status, 200)
  const mine = (await owner.visit()).html
  assert.match(mine, /&lt;script&gt;example\(\)&lt;\/script&gt;/)
  assert.match(mine, /Бот &lt;img onerror=bad&gt;/)
  assert.match(mine, /bot&quot; autofocus=&quot;bad/)
  assert.doesNotMatch(mine, /<script|<img|oc_/)
  assert.match(mine, /value="Bot &lt;img onerror=bad&gt;"/)
  const fields = { action: 'name-bot', csrf: csrf(mine), bot: botId }
  assert.equal((await owner.post({ ...fields, name: 'Бот' })).status, 400)
  assert.equal((await owner.post({ ...fields, name: 'Example Bot' })).status, 303)
  assert.equal(app.accounts.bots(first.id)[0]!.slackName, 'Example Bot')
  first.login = 'renamed'
  const second = app.github.add(11, 'first')
  const stranger = app.browser()
  assert.equal((await app.signIn(stranger, second)).status, 303)
  const empty = (await stranger.visit()).html
  assert.doesNotMatch(empty, /laptop|Example Bot|example\(\)/)
  assert.equal((await stranger.post({ ...fields, csrf: csrf(empty), name: 'Other Bot' })).status, 400)
  for (const action of ['confirm-replace', 'confirm-revoke', 'replace', 'revoke']) {
    assert.equal((await stranger.post({ action, csrf: csrf(empty), computer: id })).status, 400)
  }
  assert.equal(app.accounts.bots(first.id)[0]!.slackName, 'Example Bot')
  assert.ok(app.store.authenticate(token))
  assert.ok(issued((await app.newComputer(stranger)).html))
  assert.equal(app.accounts.computers(second.id)[0]!.name, 'laptop')
  assert.equal((await app.signIn(owner, first)).status, 303)
  assert.match((await owner.visit()).html, /Signed in as renamed/)
})

test('issue, replace and revoke use confirmations, preserve bots and show each secret once', async (t) => {
  const app = await setup(t)
  const user = app.github.add(10, 'member')
  const browser = app.browser()
  await app.signIn(browser, user)
  const issuedPage = (await app.newComputer(browser)).html
  assert.match(issuedPage, /https:\/\/connector.example.com/)
  assert.match(issuedPage, /Settings → Bots/)
  const old = issued(issuedPage)
  const { id, storeName } = app.accounts.computers(user.id)[0]!
  app.store.addBot('bot', storeName, 'U0OWNER')
  const hello = (token: string, hostName: string, bot: string) => app.orca(token, 'hello', {
    v: 1, orcaVersion: '1.4.0', hostName, bots: [{ id: bot, name: bot, agent: 'example', members: [] }]
  })
  app.store.setConnected(id, 'bot', true)
  assert.equal((await hello(old, 'first-computer', 'bot')).status, 200)
  const tokenInUse = await hello(old, 'replacement-computer', 'other-bot')
  assert.equal(tokenInUse.status, 409)
  assert.equal((await tokenInUse.json() as { error: string }).error, 'token_in_use')
  const { html } = await browser.visit()
  const fields = { csrf: csrf(html), computer: id }
  const first = await browser.post({ ...fields, action: 'confirm-replace' })
  assert.match(first.html, /current token will stop working immediately/)
  assert.equal(app.store.authenticate(old), id)
  const replacement = { ...fields, action: 'replace', confirm: confirm(first.html) }
  const token = issued((await browser.post(replacement)).html)
  assert.equal((await browser.post(replacement)).status, 400)
  assert.equal(app.store.authenticate(old), null)
  assert.equal(app.store.authenticate(token), id)
  assert.equal((await hello(token, 'replacement-computer', 'other-bot')).status, 200)
  const revoke = await browser.post({ ...fields, action: 'confirm-revoke' })
  assert.match(revoke.html, /its bots on this computer will stop receiving messages/)
  assert.equal((await browser.post({ ...fields, action: 'revoke', confirm: confirm(revoke.html) })).status, 303)
  assert.equal(app.store.authenticate(token), null)
  assert.ok(app.store.botOf(id, 'bot'))
  assert.doesNotMatch((await browser.visit()).html, /oc_/)
  assert.doesNotMatch(app.logs.join('\n'), /oc_|gho_example|example-secret/)
})

test('deleting a revoked computer cleans up its free bots and releases the name without disturbing other computers', async (t) => {
  const app = await setup(t)
  const user = app.github.add(10, 'example-user')
  const browser = app.browser()
  assert.equal((await app.signIn(browser, user)).status, 303)
  const token = issued((await app.newComputer(browser, 'desk')).html)
  const live = issued((await app.newComputer(browser, 'laptop')).html)
  const { id, storeName } = app.accounts.computers(user.id)[0]!
  const liveId = app.store.authenticate(live)!
  const exampleBot = { id: 'example-bot', name: 'Example Bot', agent: 'example', members: [] }
  app.store.takeIn(id, exampleBot)
  assert.equal((await app.orca(token, 'hello', { v: 1, orcaVersion: '1.4.0', hostName: 'desk', bots: [exampleBot] })).status, 200)
  const { helloRev } = await (await app.orca(live)).json() as { helloRev: number }
  app.store.addBot('live-bot', 'github:10:laptop', 'U0OWNER')
  const other = app.github.add(11, 'other-user')
  const otherBrowser = app.browser()
  assert.equal((await app.signIn(otherBrowser, other)).status, 303)
  const otherToken = issued((await app.newComputer(otherBrowser, 'desk')).html)
  const otherComputer = app.accounts.computers(other.id)[0]!
  app.store.addBot('other-bot', otherComputer.storeName, 'U0OWNER')
  const slackPath = `${app.path}.slack.json`
  writeFileSync(slackPath, '{"other-bot":{"bot":"xoxb-example","app":"xapp-example"}}\n')
  const credentials = [app.tokenPath, slackPath].map((path) => readFileSync(path, 'utf8'))
  app.accounts.nameBot(user.id, exampleBot.id, 'Example Bot')
  // A free bot may have data carried over from prior use, including rows without foreign keys.
  app.store.run('INSERT INTO conversations (external_id, bot_id) VALUES (?, ?)', 'example-thread', exampleBot.id)
  const history = [
    ['deliveries', "(id, external_id, seq, kind, author, body, state, expires_at) VALUES ('example-delivery', 'example-thread', 1, 'start', 'U0OWNER', '{}', 'done', 0)"],
    ['prompts', "(external_id, prompt_id, body, open) VALUES ('example-thread', 'example-prompt', '{}', 0)"],
    ['replies', "(external_id, key, outcome) VALUES ('example-thread', 'example-reply', 'done')"],
    ['slack_posts', "(key, external_id, started_at) VALUES ('example-post', 'example-thread', 0)"],
    ['slack_inbox', "(bot_id, channel, ts, user_id, mentioned, kind, created_at) VALUES ('example-bot', 'CEXAMPLE', '1', 'U0OWNER', 1, 'channel', 0)"],
    ['slack_presses', "(bot_id, channel, message_ts, action_ts, user_id, action, value, created_at) VALUES ('example-bot', 'CEXAMPLE', '1', '2', 'U0OWNER', 'stop', '1', 0)"]
  ]
  for (const [table, row] of history) app.store.run(`INSERT INTO ${table} ${row}`)

  let html = (await browser.visit()).html
  const fields = { computer: id, csrf: csrf(html) }
  assert.doesNotMatch(html, /Delete computer/)
  assert.match((await browser.post({ ...fields, action: 'confirm-delete' })).html, /Revoke this computer/)
  app.store.revokeToken(storeName)
  const adminToken = app.store.issueToken('desk')
  assert.throws(() => app.accounts.assign('desk', user), /already have a computer with that name/)
  html = (await browser.visit()).html
  assert.match(html, /Delete computer/)
  const foreign = { computer: id, csrf: csrf((await otherBrowser.visit()).html) }
  for (const action of ['confirm-delete', 'delete']) {
    assert.match((await otherBrowser.post({ ...foreign, action })).html, /not in your list/)
  }
  const review = await browser.post({ ...fields, action: 'confirm-delete' })
  assert.match(review.html, /Delete desk\?/)
  const deletion = { ...fields, action: 'delete', confirm: confirm(review.html) }
  assert.equal((await browser.post({ ...deletion, csrf: '' })).status, 403)
  assert.equal((await browser.post({ ...deletion, confirm: '' })).status, 400)
  app.advance(1)
  const held = app.orca(live, 'poll', { v: 1, helloRev })
  for (let tries = 0; app.accounts.computers(user.id)[1]?.seenAt !== app.now() && tries < 200; tries++) await sleep(5)
  assert.equal(app.accounts.computers(user.id)[1]?.seenAt, app.now())
  assert.equal((await browser.post(deletion)).status, 303)
  app.advance(MEMBERSHIP_INTERVAL - 1)
  await app.computersPage.upkeep()
  assert.equal(app.accounts.member(user.id)?.confirmedAt, app.now())
  assert.equal((await held).status, 200)
  assert.deepEqual(app.logged('github-computer-deleted'), [
    { event: 'github-computer-deleted', githubId: user.id, login: user.login, computer: id, name: storeName }
  ])
  assert.equal(app.store.bot(exampleBot.id), null)
  assert.equal(new SlackStore(app.store).botName(exampleBot.id), undefined)
  for (const [table] of [['conversations'], ...history]) assert.equal(app.store.get(`SELECT 1 FROM ${table}`), undefined)
  for (const table of ['computer_hosts', 'computer_bot_names', 'computer_token_epochs', 'github_computers']) {
    assert.equal(app.store.get(`SELECT 1 FROM ${table} WHERE computer_id = ?`, id), undefined)
  }
  assert.equal(app.store.get('SELECT 1 FROM computers WHERE id = ?', id), undefined)
  assert.deepEqual(app.store.all('PRAGMA foreign_key_check'), [])
  assert.deepEqual([app.tokenPath, slackPath].map((path) => readFileSync(path, 'utf8')), credentials)
  assert.equal(app.store.authenticate(live), liveId)
  assert.equal(app.store.authenticate(otherToken), otherComputer.id)
  assert.ok(app.store.botOf(liveId, 'live-bot'))
  assert.ok(app.store.botOf(otherComputer.id, 'other-bot'))

  assert.equal((await app.signIn(browser, user)).status, 303)
  const recreated = issued((await app.newComputer(browser, 'desk')).html)
  const newId = app.store.authenticate(recreated)!
  assert.ok(newId > id)
  assert.equal(app.store.authenticate(token), null)
  app.store.revokeToken(storeName)
  const nextFields = { csrf: csrf((await browser.visit()).html), computer: newId }
  const nextReview = await browser.post({ ...nextFields, action: 'confirm-delete' })
  assert.equal((await browser.post({ ...nextFields, action: 'delete', confirm: confirm(nextReview.html) })).status, 303)
  await exec(process.execPath, ['--import', app.github.asModule('/users/'), MAIN, 'token', 'assign', 'desk', user.login, '--db', app.path])
  const assignedId = app.store.authenticate(adminToken)!
  assert.equal(app.accounts.computers(user.id)[0]?.id, assignedId)
  app.store.revokeToken('desk')
  const assignedFields = { ...nextFields, computer: assignedId }
  const assignedReview = await browser.post({ ...assignedFields, action: 'confirm-delete' })
  assert.equal((await browser.post({ ...assignedFields, action: 'delete', confirm: confirm(assignedReview.html) })).status, 303)
  assert.notEqual(app.store.authenticate(app.store.issueToken('desk')), assignedId)
})

test('deletion rechecks token epochs and Slack connections, then deletes disconnected bots with owners', async (t) => {
  const slack = await new FakeSlack().start()
  let bot: SlackBot | undefined
  t.after(async () => {
    await bot?.stop()
    slack.stop()
  })
  const app = await setup(t, SETUP, undefined, (store, path) => new SlackConnect({
    store, tokenFile: new TokenFile(`${path}.slack.json`), publicUrl: () => GITHUB_ORIGIN, apiUrl: slack.url,
    log: () => {}, startBot: () => assert.fail('unexpected Slack installation'),
    stopBot: async (id) => { if (id === bot?.id) await bot.stop() }
  }))
  const user = app.github.add(10, 'example-user')
  const browser = app.browser()
  await app.signIn(browser, user)
  await app.newComputer(browser, 'desk')
  const { id, storeName } = app.accounts.computers(user.id)[0]!
  app.store.revokeToken(storeName)
  const cli = (...args: string[]) => exec(process.execPath, [MAIN, ...args, '--db', app.path])
  const fields = { computer: id, csrf: csrf((await browser.visit()).html) }
  const review = () => browser.post({ ...fields, action: 'confirm-delete' })
  const remove = (html: string) => browser.post({ ...fields, action: 'delete', confirm: confirm(html) })
  const first = await review()
  const token = app.store.issueToken(storeName)
  assert.match((await remove(first.html)).html, /Revoke this computer/)
  assert.equal(app.store.authenticate(token), id)
  app.store.revokeToken(storeName)
  assert.match((await remove(first.html)).html, /computer or its token has changed/)

  const second = await review()
  app.store.addBot('slack-bot', storeName, 'U0OWNER')
  new SlackStore(app.store).setApp('slack-bot', {
    appId: APP, botUserId: BOT, teamId: TEAM, teamName: 'Example Workspace', onlyOwner: true, channels: []
  })
  app.store.setConnected(id, 'slack-bot', true)
  const tokens = new TokenFile(`${app.path}.slack.json`)
  tokens.set('slack-bot', TOKENS)
  bot = new SlackBot({ store: app.store, botId: 'slack-bot', tokens: TOKENS, log: () => {}, apiUrl: slack.url })
  bot.start()
  await until('Slack socket connected', () => slack.sockets.size === 1)

  app.store.addBot('owned-bot', storeName, 'U0OWNER', true)
  app.store.setConnected(id, 'owned-bot', true)
  const declined = await remove(second.html)
  assert.equal(declined.status, 400)
  assert.match(declined.html, /Disconnect these bots from Slack before deleting the computer: owned-bot, slack-bot/)
  assert.match(declined.html, /Issue a new computer token.*disconnect the bots.*revoke the token/)
  assert.match(declined.html, /slack remove/)
  app.store.setConnected(id, 'owned-bot', false)
  app.store.setConnected(id, 'slack-bot', false)
  const blocked = await review()
  assert.equal(blocked.status, 400)
  assert.match(blocked.html, /before deleting the computer: slack-bot\./)

  app.store.setConnected(id, 'slack-bot', true)
  await cli('slack', 'remove', 'slack-bot')
  assert.equal(app.store.bot('slack-bot')?.owner, 'U0OWNER')
  assert.equal(app.store.bot('slack-bot')?.connected, false)
  assert.equal(app.store.bot('slack-bot')?.slack, null)
  assert.deepEqual(tokens.read(), {})
  assert.equal(slack.sockets.size, 1)
  await slack.say('U0OWNER', `<@${BOT}> A late message`)
  assert.deepEqual(app.store.all('SELECT * FROM slack_inbox'), [])
  const final = await review()
  assert.equal((await remove(final.html)).status, 303)
  await until('old Slack socket closed', () => slack.sockets.size === 0)
  assert.equal(app.store.bot('slack-bot'), null)
  assert.equal(app.store.bot('owned-bot'), null)
  assert.deepEqual(app.store.all('PRAGMA foreign_key_check'), [])
})

test('administrator assignments resolve the exact account before its first sign-in', async (t) => {
  const app = await setup(t)
  const first = app.github.add(10, 'original')
  const unmanaged = app.store.issueToken('existing')
  const who = await lookupGitHubUser('Original', app.github.fetch)
  assert.equal(who.id, first.id)
  const { stdout } = await exec(process.execPath, [
    '--import', app.github.asModule('/users/'), MAIN, 'token', 'assign', 'existing', 'Original', '--db', app.path
  ])
  assert.match(stdout, /"githubId":10,"login":"original"/)
  assert.throws(() => app.accounts.assign('existing', who), /already has a GitHub owner/)
  await assert.rejects(lookupGitHubUser('missing', app.github.fetch))
  first.login = 'renamed'
  const second = app.github.add(11, 'original')
  const browser = app.browser()
  await app.signIn(browser, second)
  assert.doesNotMatch((await browser.visit()).html, /existing/)
  assert.ok(app.store.authenticate(unmanaged))
  await app.signIn(browser, first)
  assert.match((await browser.visit()).html, /existing/)
})

test('unassign takes a CLI computer out of the membership checks without changing a live connection', async (t) => {
  const app = await setup(t)
  const user = app.github.add(10, 'example-user')
  const browser = app.browser()
  await app.signIn(browser, user)
  const token = app.store.issueToken('desk')
  const id = app.accounts.assign('desk', user)
  app.store.addBot('example-bot', 'desk', 'U0OWNER', true)
  app.store.setConnected(id, 'example-bot', true)
  const bot = app.store.botOf(id, 'example-bot')
  const before = app.store.credential(token)
  const { helloRev } = await (await app.orca(token)).json() as { helloRev: number }
  assert.match((await browser.visit()).html, /<h2>desk<\/h2>/)
  app.advance(MEMBERSHIP_INTERVAL)
  const held = app.orca(token, 'poll', { v: 1, helloRev })
  for (let tries = 0; app.accounts.computers(user.id)[0]?.seenAt !== app.now() && tries < 200; tries++) await sleep(5)
  assert.equal(app.accounts.computers(user.id)[0]?.seenAt, app.now())
  const { stdout, stderr } = await exec(process.execPath, [MAIN, 'token', 'unassign', 'desk', '--db', app.path])
  assert.match(stdout, /"event":"github-computer-unassigned".*"githubId":10.*"login":"example-user"/)
  assert.doesNotMatch(stderr, /active again/)
  assert.doesNotMatch((await browser.visit()).html, /<h2>desk<\/h2>/)
  assert.deepEqual(app.store.credential(token), before)
  assert.deepEqual(app.store.botOf(id, 'example-bot'), bot)
  const calls = app.github.calls.length
  user.orgs.set(GITHUB_ORG, 'absent')
  await app.computersPage.upkeep()
  assert.equal(app.github.calls.length, calls)
  assert.equal((await held).status, 200)
  assert.equal(app.store.authenticate(token), id)
})

test('unassign restores a suspended CLI token in a new epoch and refuses a web computer', async (t) => {
  const app = await setup(t)
  const user = app.github.add(10, 'example-user')
  const browser = app.browser()
  await app.signIn(browser, user)
  const webToken = issued((await app.newComputer(browser, 'laptop')).html)
  const token = app.store.issueToken('desk')
  const id = app.accounts.assign('desk', user)
  const { epoch } = app.store.credential(token)!
  const cli = (name: string) => exec(process.execPath, [MAIN, 'token', 'unassign', name, '--db', app.path])
  assert.ok(app.accounts.suspend(user).includes(id))
  assert.equal(app.store.authenticate(token), null)
  assert.equal(app.store.authenticate(webToken), null)
  await assert.rejects(cli('github:10:laptop'), /created on the computers page/)
  const { stdout, stderr } = await cli('desk')
  assert.match(stdout, /"event":"github-computer-unassigned".*"githubId":10.*"login":"example-user"/)
  assert.match(stderr, /suspended token is active again/)
  assert.deepEqual(app.store.credential(token), { computer: id, epoch: epoch + 2 })
  assert.equal((await app.orca(token)).status, 200)
  assert.equal((await app.orca(webToken)).status, 401)
  assert.equal(app.accounts.ownerOf('desk'), undefined)
  assert.notEqual(app.accounts.member(user.id)?.suspended, 0)
  assert.equal((await app.signIn(browser, user)).status, 303)
  assert.doesNotMatch((await browser.visit()).html, /<h2>desk<\/h2>/)
  assert.ok(app.store.authenticate(webToken))
  assert.deepEqual(app.store.credential(token), { computer: id, epoch: epoch + 2 })
})

test('daily checks leave credentials alone on outages, then suspend held polls and restore on sign-in', async (t) => {
  const app = await setup(t)
  const user = app.github.add(10, 'member')
  const browser = app.browser()
  await app.signIn(browser, user)
  const token = issued((await app.newComputer(browser)).html)
  const computer = app.accounts.computers(user.id)[0]!
  const unmanaged = app.store.issueToken('unmanaged')
  app.store.addBot('bot', computer.storeName, 'U0OWNER')
  assert.equal(statSync(app.tokenPath).mode & 0o777, 0o600)
  for (const failure of ['network', 'error', 'rate_limit', 'approval', 'hidden', 'sso'] as const) {
    user.orgs.set(GITHUB_ORG, failure)
    app.advance(MEMBERSHIP_INTERVAL)
    await app.computersPage.upkeep()
    assert.equal(app.store.authenticate(token), computer.id)
    user.orgs.set(GITHUB_ORG, 'active')
    app.advance(RETRY_INTERVAL)
    await app.computersPage.upkeep()
  }
  assert.match(app.logs.join('\n'), /github-membership-check-failed/)
  user.orgs.set(GITHUB_ORG, 'absent')
  app.advance(MEMBERSHIP_INTERVAL)
  const hello = await app.orca(token)
  const { helloRev } = await hello.json() as { helloRev: number }
  app.advance(1)
  const held = app.orca(token, 'poll', { v: 1, helloRev })
  for (let tries = 0; app.accounts.computers(user.id)[0]?.seenAt !== app.now() && tries < 200; tries++) await sleep(5)
  assert.equal(app.accounts.computers(user.id)[0]?.seenAt, app.now())
  await app.computersPage.upkeep()
  assert.equal((await held).status, 409)
  assert.equal((await app.orca(token)).status, 401)
  assert.ok(app.store.authenticate(unmanaged))
  assert.ok(app.store.bot('bot'))
  assert.equal((await app.signIn(browser, user)).status, 403)
  user.orgs.set(GITHUB_ORG, 'active')
  assert.equal((await app.signIn(browser, user)).status, 303)
  assert.equal((await app.orca(token)).status, 200)
  assert.match(app.logs.join('\n'), /github-token-suspended.*"reason":"inactive"/)
  assert.match(app.logs.join('\n'), /github-token-restored/)
})

test('a second 401 from either GitHub endpoint suspends with another active member and can be made permanent', async (t) => {
  const app = await setup(t)
  const user = app.github.add(10, 'member')
  const browser = app.browser()
  await app.signIn(browser, user)
  const token = issued((await app.newComputer(browser)).html)
  app.advance(3 * RETRY_INTERVAL)
  const other = app.browser()
  await app.signIn(other, app.github.add(11, 'other'))
  await app.newComputer(other)
  user.revoked = true
  app.advance(MEMBERSHIP_INTERVAL - 3 * RETRY_INTERVAL)
  await app.computersPage.upkeep()
  assert.equal((await app.orca(token)).status, 200)
  app.advance(RETRY_INTERVAL - 1)
  await app.computersPage.upkeep()
  assert.equal((await app.orca(token)).status, 200)
  user.revoked = false
  user.orgs.set(GITHUB_ORG, 'unauthorized')
  app.advance(1)
  await app.computersPage.upkeep()
  assert.equal((await app.orca(token)).status, 401)
  assert.match(app.logs.join('\n'), /github-token-suspended.*"reason":"unauthorized"/)
  app.store.revokeToken(app.accounts.computers(user.id)[0]!.storeName)
  user.orgs.set(GITHUB_ORG, 'active')
  assert.equal((await app.signIn(browser, user)).status, 303)
  assert.equal((await app.orca(token)).status, 401)
})

test('repeated 401s without an active comparison use the seven-day limit', async (t) => {
  const app = await setup(t)
  const user = app.github.add(10, 'member')
  const browser = app.browser()
  await app.signIn(browser, user)
  const token = issued((await app.newComputer(browser)).html)
  user.revoked = true
  await app.hourly(25)
  assert.ok(app.store.authenticate(token))

  const other = app.github.add(11, 'other')
  const otherBrowser = app.browser()
  await app.signIn(otherBrowser, other)
  await app.newComputer(otherBrowser)
  for (const problem of ['rate_limit', 'error'] as const) {
    other.orgs.set(GITHUB_ORG, problem)
    await app.hourly(1)
    assert.ok(app.store.authenticate(token))
  }
  await app.hourly(7 * 24 - 28)
  assert.ok(app.store.authenticate(token))
  await app.hourly(1)
  assert.equal(app.store.authenticate(token), null)
  assert.equal(app.logged('github-token-suspended')[0]?.reason, 'unconfirmed')
})

test('daily checks refresh rotating GitHub credentials before testing membership', async (t) => {
  const app = await setup(t)
  const user = app.github.add(10, 'member')
  app.github.expiring(user)
  const browser = app.browser()
  await app.signIn(browser, user)
  const token = issued((await app.newComputer(browser)).html)
  app.advance(MEMBERSHIP_INTERVAL)
  app.github.calls.length = 0
  await app.computersPage.upkeep()
  assert.deepEqual(app.github.calls, [
    'POST /login/oauth/access_token', 'GET /user', 'GET /user/memberships/orgs/example-org'
  ])
  assert.ok(app.store.authenticate(token))
  assert.match(readFileSync(app.tokenPath, 'utf8'), /ghr_example_10_1/)
  assert.doesNotMatch(app.logs.join('\n'), /gho_example|ghr_example/)
  const other = app.browser()
  app.advance(3 * RETRY_INTERVAL)
  await app.signIn(other, app.github.add(11, 'other'))
  await app.newComputer(other)
  user.revoked = true
  app.advance(MEMBERSHIP_INTERVAL - 3 * RETRY_INTERVAL)
  await app.computersPage.upkeep()
  assert.ok(app.store.authenticate(token))
  app.advance(RETRY_INTERVAL)
  await app.computersPage.upkeep()
  assert.equal(app.store.authenticate(token), null)
})

test('a lost refresh response followed by a rejected old refresh token suspends only after seven days', async (t) => {
  const app = await setup(t)
  const user = app.github.add(10, 'member')
  app.github.expiring(user)
  const browser = app.browser()
  await app.signIn(browser, user)
  const token = issued((await app.newComputer(browser)).html)
  user.refresh!.loseResponse = true
  app.advance(MEMBERSHIP_INTERVAL)
  await app.computersPage.upkeep()
  assert.ok(app.store.authenticate(token))
  app.advance(MEMBERSHIP_INTERVAL)
  await app.computersPage.upkeep()
  assert.ok(app.store.authenticate(token))
  assert.match(app.logs.join('\n'), /github-token-refresh-uncertain/)
  await app.hourly(5 * 24 - 1)
  assert.ok(app.store.authenticate(token))
  await app.hourly(1)
  assert.equal(app.store.authenticate(token), null)
})

test('without a clear answer an hourly retry goes on for seven days, then suspends after a warning', async (t) => {
  const app = await setup(t)
  const user = app.github.add(10, 'member')
  const browser = app.browser()
  await app.signIn(browser, user)
  const token = issued((await app.newComputer(browser)).html)
  // Someone who left can bring this about: GitHub counts all their requests towards one limit.
  user.orgs.set(GITHUB_ORG, 'rate_limit')
  await app.hourly(6 * 24 - 1)
  assert.equal(app.logged('github-membership-check-failed').length, 5 * 24)
  assert.equal(app.logged('github-suspension-ahead').length, 0)
  await app.hourly(1)
  const [warning, ...more] = app.logged('github-suspension-ahead')
  assert.equal(Date.parse(warning!.suspendAt as string) - Date.parse(warning!.confirmedAt as string), 7 * 24 * RETRY_INTERVAL)
  await app.hourly(23)
  assert.ok(app.store.authenticate(token))
  await app.hourly(1)
  assert.equal(app.store.authenticate(token), null)
  assert.equal(more.length, 0)
  assert.equal(app.logged('github-token-suspended')[0]?.reason, 'unconfirmed')
  user.orgs.set(GITHUB_ORG, 'active')
  assert.equal((await app.signIn(browser, user)).status, 303)
  assert.ok(app.store.authenticate(token))
  // One confirmation starts the seven days anew.
  user.orgs.set(GITHUB_ORG, 'error')
  await app.hourly(6 * 24)
  user.orgs.set(GITHUB_ORG, 'active')
  await app.hourly(1)
  user.orgs.set(GITHUB_ORG, 'error')
  await app.hourly(6 * 24)
  assert.ok(app.store.authenticate(token))
})

test('a server that was off for longer than the limit warns a day before it suspends', async (t) => {
  const app = await setup(t)
  const user = app.github.add(10, 'member')
  const browser = app.browser()
  await app.signIn(browser, user)
  const token = issued((await app.newComputer(browser)).html)
  user.orgs.set(GITHUB_ORG, 'network')
  app.advance(30 * MEMBERSHIP_INTERVAL)
  await app.computersPage.upkeep()
  assert.equal(app.logged('github-suspension-ahead').length, 1)
  await app.hourly(23)
  assert.ok(app.store.authenticate(token))
  await app.hourly(1)
  assert.equal(app.store.authenticate(token), null)
})

test('leaving an organization suspends only when every allowed organization gives a clear denial', async (t) => {
  const app = await setup(t, { ...SETUP, orgs: [GITHUB_ORG, 'example-other'] })
  const people = [app.github.add(10, 'left'), app.github.add(11, 'unclear', 'active', 'example-other')] as const
  people[0].orgs.set('example-other', 'approval')
  const tokens: string[] = []
  for (const person of people) {
    const browser = app.browser()
    await app.signIn(browser, person)
    tokens.push(issued((await app.newComputer(browser)).html))
  }
  people[0].orgs.set(GITHUB_ORG, 'absent')
  people[1].orgs.set('example-other', 'approval')
  app.advance(MEMBERSHIP_INTERVAL)
  await app.computersPage.upkeep()
  assert.ok(app.store.authenticate(tokens[0]!))
  assert.ok(app.store.authenticate(tokens[1]!))
  assert.equal((await app.signIn(app.browser(), people[0])).status, 403)
  assert.ok(app.store.authenticate(tokens[0]!))
  people[0].orgs.set('example-other', 'absent')
  await app.hourly(1)
  assert.equal(app.store.authenticate(tokens[0]!), null)
})

test('an organization ID mismatch blocks sign-in and suspends unconfirmed tokens after a warning', async (t) => {
  const app = await setup(t)
  const [member, stranger] = [app.github.add(10, 'member'), app.github.add(11, 'stranger', 'absent')]
  const browser = app.browser()
  await app.signIn(browser, member)
  const token = issued((await app.newComputer(browser)).html)
  app.github.orgIds.set(GITHUB_ORG, 2000)
  member.orgs.set(GITHUB_ORG, 'absent')
  stranger.orgs.set(GITHUB_ORG, 'active')
  const refused = await app.signIn(app.browser(), stranger)
  assert.equal(refused.status, 503)
  assert.match(refused.html, /not the one it knew before/)
  assert.equal(app.accounts.member(stranger.id), undefined)
  assert.equal((await app.signIn(app.browser(), member)).status, 503)
  await app.hourly(6 * 24 - 1)
  assert.ok(app.store.authenticate(token))
  assert.equal(app.logged('github-suspension-ahead').length, 0)
  await app.hourly(1)
  const [warning] = app.logged('github-suspension-ahead')
  assert.deepEqual(warning, {
    event: 'github-suspension-ahead', githubId: 10, login: 'member',
    reason: 'organization', organization: GITHUB_ORG, knownId: 1000, foundId: 2000,
    command: `orca-connector org accept ${GITHUB_ORG}`,
    confirmedAt: new Date(app.now() - 6 * MEMBERSHIP_INTERVAL).toISOString(),
    suspendAt: new Date(app.now() + MEMBERSHIP_INTERVAL).toISOString()
  })
  assert.deepEqual(app.logged('github-membership-check-failed')[0], {
    event: 'github-membership-check-failed', githubId: 10, login: 'member',
    reason: 'organization', organization: GITHUB_ORG, knownId: 1000, foundId: 2000
  })
  await app.hourly(23)
  assert.ok(app.store.authenticate(token))
  await app.hourly(1)
  assert.equal(app.store.authenticate(token), null)
  const { stdout } = await exec(process.execPath, ['--import', app.github.asModule('/orgs/'), MAIN, 'org', 'accept', 'Example-Org', '--db', app.path])
  assert.match(stdout, /"organization":"example-org","id":2000/)
  assert.equal((await app.signIn(app.browser(), stranger)).status, 303)
  assert.equal(app.store.authenticate(token), null)
})

test('a 401 for several people at once is about the app: nobody is suspended before the seven days', async (t) => {
  const app = await setup(t)
  const tokens: string[] = []
  const people = [app.github.add(10, 'one'), app.github.add(11, 'two')]
  for (const person of people) {
    const browser = app.browser()
    await app.signIn(browser, person)
    tokens.push(issued((await app.newComputer(browser)).html))
    // They are never due together, so the second is asked along with the first.
    app.advance(3 * RETRY_INTERVAL)
  }
  people.forEach((person) => { person.revoked = true })
  const working = () => tokens.filter((token) => app.store.authenticate(token)).length
  await app.hourly(30)
  assert.equal(working(), 2)
  assert.equal(app.logged('github-app-unauthorized')[0]?.people, 2)
  // Once the app works for one again, the other still has the seven days.
  await app.signIn(app.browser(), people[0]!)
  await app.hourly(48)
  assert.equal(working(), 2)
  await app.hourly(4 * 24)
  assert.equal(working(), 1)
  // Alone again with a 401, while the app works for another: that is this person's own.
  await app.signIn(app.browser(), people[1]!)
  people[1]!.revoked = true
  await app.hourly(24)
  assert.equal(working(), 2)
  await app.hourly(1)
  assert.equal(working(), 1)
})

test('a sign-in check suspends immediately when membership becomes pending', async (t) => {
  const app = await setup(t)
  const user = app.github.add(10, 'member')
  const browser = app.browser()
  await app.signIn(browser, user)
  const token = issued((await app.newComputer(browser)).html)
  user.orgs.set(GITHUB_ORG, 'pending')
  assert.match((await app.signIn(app.browser(), user)).html, /membership is pending/)
  assert.equal((await app.orca(token)).status, 401)
  assert.match((await browser.visit()).html, /Sign in with GitHub/)
})

test('strangers with unfinished sign-ins or made-up codes keep nobody out, and are one line in the log', async (t) => {
  const app = await setup(t)
  const user = app.github.add(10, 'member')
  for (let index = 0; index < 200; index++) assert.equal((await app.browser().begin()).status, 303)
  assert.equal((await app.signIn(app.browser(), user)).status, 303)
  const gate = Promise.withResolvers<void>()
  app.github.gate = gate.promise
  const from = (address: string) => ({ headers: { 'x-forwarded-for': `10.9.9.9, ${address}` } })
  const strangers = await Promise.all(Array.from({ length: 4 }, async () => {
    const browser = app.browser()
    const { headers } = await browser.begin()
    const callback = app.github.approve(headers.get('location')!, user)
    callback.searchParams.set('code', 'made-up')
    return { browser, callback }
  }))
  const held = strangers.map(({ browser, callback }) => browser.visit(callback, from('192.0.2.1')))
  for (let tries = 0; app.github.calls.filter((call) => call.startsWith('POST')).length < 5 && tries < 200; tries++) await sleep(5)
  const next = async (address: string) => {
    const browser = app.browser()
    const { headers } = await browser.begin()
    return browser.visit(app.github.approve(headers.get('location')!, user), from(address))
  }
  assert.equal((await next('192.0.2.1')).status, 429)
  const member = next('192.0.2.2')
  gate.resolve()
  assert.equal((await member).status, 303)
  assert.deepEqual((await Promise.all(held)).map(({ status }) => status), [403, 403, 403, 403])
  assert.equal((await next('192.0.2.1')).status, 303)
  for (let index = 0; index < 50; index++) await app.browser().visit('/github/oauth/callback')
  assert.equal(app.logged('github-callbacks-refused').length, 0)
  await app.computersPage.upkeep()
  await app.computersPage.upkeep()
  assert.deepEqual(app.logged('github-callbacks-refused'), [
    { event: 'github-callbacks-refused', count: 55, reasons: 'busy:1,code:4,state:50' }
  ])
  assert.equal(app.logged('github-sign-in-refused').length, 0)
})

test('a sign-in cookie hides what it holds, and a changed one is refused', async (t) => {
  const app = await setup(t)
  const user = app.github.add(10, 'member')
  const browser = app.browser()
  const start = await browser.begin()
  const callback = app.github.approve(start.headers.get('location')!, user)
  const sealed = browser.cookies.get('__Host-orca_github_flow')!
  assert.match(start.headers.getSetCookie().join('\n'), /__Host-orca_github_flow=.*HttpOnly; SameSite=Lax; Secure/)
  assert.ok(!Buffer.from(sealed, 'base64url').includes(callback.searchParams.get('state')!))
  const bytes = Buffer.from(sealed, 'base64url')
  bytes[bytes.length - 1]! ^= 1
  browser.cookies.set('__Host-orca_github_flow', bytes.toString('base64url'))
  assert.equal((await browser.visit(callback)).status, 403)
  assert.equal(app.github.calls.length, 0)
})

test('computers and browser sessions have a limit for each person', async (t) => {
  const app = await setup(t)
  const browser = app.browser()
  const user = app.github.add(10, 'member')
  await app.signIn(browser, user)
  for (let index = 0; index < MAX_COMPUTERS; index++) {
    assert.equal((await app.newComputer(browser, `computer-${index}`)).status, 200)
  }
  assert.match((await app.newComputer(browser, 'extra')).html, /up to 10 computers/)
  assert.equal(app.accounts.computers(user.id).length, MAX_COMPUTERS)
  for (let index = 0; index < 9; index++) await app.signIn(app.browser(), user)
  assert.match((await browser.visit()).html, /Signed in as member/)
  await app.signIn(app.browser(), user)
  assert.match((await browser.visit()).html, /Sign in with GitHub/)
})

test('opens a previous database and holds suspended hashes out of the legacy authentication column', async (t) => {
  const app = await setup(t, SETUP, (path) => {
    const old = new DatabaseSync(path)
    old.exec(readFileSync('test/made-by-82756e0.sql', 'utf8'))
    old.close()
  })
  const browser = app.browser()
  const user = app.github.add(10, 'member')
  await app.signIn(browser, user)
  const token = issued((await app.newComputer(browser)).html)
  const legacyToken = app.store.issueToken('legacy')
  const old = new DatabaseSync(app.path)
  // The previous server checks the schema version and this exact token hash column.
  const check = (id: number) => old.prepare('SELECT token_hash FROM computers WHERE id = ?').get(id)?.token_hash
  const id = app.store.authenticate(token)!
  const legacyId = app.store.authenticate(legacyToken)!
  assert.deepEqual(check(id), Uint8Array.from(createHash('sha256').update(token).digest()))
  user.orgs.set(GITHUB_ORG, 'absent')
  await app.signIn(app.browser(), user)
  assert.equal(old.prepare('PRAGMA user_version').get()?.user_version, 2)
  assert.equal(check(id), null)
  assert.deepEqual(check(legacyId), Uint8Array.from(createHash('sha256').update(legacyToken).digest()))
  assert.throws(() => old.prepare('UPDATE computers SET token_hash = ? WHERE id = ?').run(Buffer.alloc(32), id), /suspended/)
  old.close()
})
