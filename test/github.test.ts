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
import { GitHubStore, MAX_COMPUTERS, MEMBERSHIP_INTERVAL } from '../src/github/store.js'
import { createConnectorServer } from '../src/host/server.js'
import { Store } from '../src/store/store.js'
import { FakeGitHub, GITHUB_ID, GITHUB_ORG, GITHUB_ORIGIN, GITHUB_SECRET } from './fake-github.js'
import { startServer } from './harness.js'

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
    return { status: response.status, html: await response.text(), headers: response.headers }
  }

  post(fields: Record<string, string | number>, origin = this.publicOrigin) {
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

async function setup(t: TestContext, settings: GitHubSettings = SETUP, before?: (path: string) => void) {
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
  const computersPage = new ComputersPage(store, tokenPath, settings, log, now, github.fetch)
  const { server, stop } = createConnectorServer({
    store, publicUrl: () => settings.origin, log, computersPage, now, tickMs: 5, holdMs: 2000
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
  return {
    accounts, browser, computersPage, github, logs, newComputer, orca, path, signIn, store, tokenPath, now,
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
    [app.github.add(14, 'needs-sso', 'sso'), /requires organization single sign-on/]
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

test('browser forms require CSRF and same Origin, with distinct browser and Orca credentials', async (t) => {
  const app = await setup(t)
  const browser = app.browser()
  const person = app.github.add(10, 'member')
  const pre = csrf((await browser.visit()).html)
  assert.equal((await browser.post({ action: 'sign-in', csrf: 'a'.repeat(43) })).status, 403)
  assert.equal((await browser.post({ action: 'sign-in', csrf: pre }, 'https://other.example.com')).status, 403)
  const signedIn = await app.signIn(browser, person)
  assert.equal(signedIn.headers.get('location'), '/computers')
  assert.match(signedIn.headers.getSetCookie().join('\n'), /__Host-orca_session=.*HttpOnly; SameSite=Lax; Secure/)
  assert.match(signedIn.headers.get('content-security-policy')!, /default-src 'none'.*frame-ancestors 'none'/)
  assert.equal(signedIn.headers.get('referrer-policy'), 'no-referrer')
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

test('administrator assignments resolve the exact account before its first sign-in', async (t) => {
  const app = await setup(t)
  const first = app.github.add(10, 'original')
  const unmanaged = app.store.issueToken('existing')
  const who = await lookupGitHubUser('Original', app.github.fetch)
  assert.equal(who.id, first.id)
  const fakeApi = `data:text/javascript,${encodeURIComponent(`
    const realFetch = globalThis.fetch
    globalThis.fetch = (input, options) => {
      const url = new URL(input)
      if (url.origin !== 'https://api.github.com' || !url.pathname.startsWith('/users/')) throw new Error('unexpected URL')
      return realFetch(${JSON.stringify(app.github.origin)} + url.pathname, options)
    }
  `)}`
  const { stdout } = await exec(process.execPath, [
    '--import', fakeApi, MAIN, 'token', 'assign', 'existing', 'Original', '--db', app.path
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

test('a 401 from GitHub identity suspends and an admin can permanently revoke a suspended token', async (t) => {
  const app = await setup(t)
  const user = app.github.add(10, 'member')
  const browser = app.browser()
  await app.signIn(browser, user)
  const token = issued((await app.newComputer(browser)).html)
  user.revoked = true
  app.advance(MEMBERSHIP_INTERVAL)
  await app.computersPage.upkeep()
  assert.equal((await app.orca(token)).status, 401)
  assert.match(app.logs.join('\n'), /github-token-suspended.*"reason":"unauthorized"/)
  app.store.revokeToken(app.accounts.computers(user.id)[0]!.storeName)
  assert.equal((await app.signIn(browser, user)).status, 303)
  assert.equal((await app.orca(token)).status, 401)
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
  user.revoked = true
  app.advance(MEMBERSHIP_INTERVAL)
  await app.computersPage.upkeep()
  assert.equal(app.store.authenticate(token), null)
})

test('a lost refresh response followed by a rejected old refresh token preserves computer access', async (t) => {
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

test('sign-in attempts and pending flows are bounded, and computers have a per-owner limit', async (t) => {
  const app = await setup(t)
  const browser = app.browser()
  const user = app.github.add(10, 'member')
  await app.signIn(browser, user)
  for (let index = 0; index < MAX_COMPUTERS; index++) {
    assert.equal((await app.newComputer(browser, `computer-${index}`)).status, 200)
  }
  assert.match((await app.newComputer(browser, 'extra')).html, /up to 10 computers/)
  assert.equal(app.accounts.computers(user.id).length, MAX_COMPUTERS)
  for (let index = 0; index < 64; index++) assert.equal((await app.browser().begin()).status, 303)
  assert.equal((await app.browser().begin()).status, 429)
  app.advance(10 * 60_000)
  const repeat = app.browser()
  for (let index = 0; index < 120; index++) assert.equal((await repeat.begin()).status, 303)
  assert.equal((await repeat.begin()).status, 429)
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
