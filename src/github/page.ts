import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Log } from '../host/server.js'
import { slackBotName, validSlackBotName } from '../slack/manifest.js'
import { Refused, type Store } from '../store/store.js'
import { COMPUTERS_PATH, GITHUB_CALLBACK, GitHubOAuth, GitHubRefusal, type GitHubSettings, type GitHubUser } from './client.js'
import { COMPUTER_NAME, GitHubStore, GitHubTokens } from './store.js'

const FLOW_MS = 10 * 60_000
const SESSION_MS = 8 * 60 * 60_000
const MAX_PENDING = 64
const MAX_ATTEMPTS = 120
const MAX_EXCHANGES = 8
const MAX_SESSIONS = 4096
const FORM_BYTES = 4096
const ID = /^[\w-]{43}$/

const randomId = () => randomBytes(32).toString('base64url')
const hash = (id: string) => createHash('sha256').update(id).digest('base64url')
const same = (left: string | null, right: string) =>
  left !== null && ID.test(left) && timingSafeEqual(Buffer.from(left), Buffer.from(right))

const escape = (value: string | number) => String(value)
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')

type Session = { owner: number; csrf: string; until: number }
type Pending = { state: string; verifier: string; until: number }
type Computer = ReturnType<GitHubStore['computers']>[number]

const messages = {
  state: 'This sign-in attempt expired or belongs to a different browser. Start again here.',
  declined: 'GitHub authorization was cancelled. Start again here.',
  code: 'GitHub rejected the sign-in code. Start again here.',
  scope: 'Allow GitHub to share your organization memberships and sign in again.',
  approval: 'The organization has not approved this GitHub OAuth app. Ask an organization owner to approve it, then sign in again.',
  sso: 'GitHub requires organization single sign-on. Authorize the OAuth app for the organization, then sign in again.',
  pending: 'Your GitHub organization membership is pending. Accept the invitation to sign in.',
  inactive: 'You need an active membership in an allowed GitHub organization.',
  rate_limit: 'GitHub is limiting requests. Try again later.',
  unavailable: 'GitHub could not verify your account or membership. If your organization restricts OAuth apps, ask an owner to check approval.',
  unauthorized: 'GitHub no longer accepts this authorization. Sign in again to authorize the app.',
  busy: 'Too many sign-in attempts. Try again in a few minutes.'
}

function document(response: ServerResponse, status: number, content: string): void {
  response.writeHead(status, { 'content-type': 'text/html; charset=utf-8' })
  response.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>My computers · Orca Connector</title><main><h1>My computers</h1>${content}</main></html>`)
}

const hidden = (name: string, value: string | number) =>
  `<input type="hidden" name="${name}" value="${escape(value)}">`
const form = (action: string, csrf: string, fields: string, button: string) =>
  `<form method="post" action="${COMPUTERS_PATH}">${hidden('action', action)}${hidden('csrf', csrf)}${fields}<button>${button}</button></form>`
const back = `<p><a href="${COMPUTERS_PATH}">Back to my computers</a></p>`

async function readForm(request: IncomingMessage, response: ServerResponse): Promise<URLSearchParams | undefined> {
  if (request.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded') return
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    bytes += chunk.length
    if (bytes > FORM_BYTES) {
      response.setHeader('connection', 'close')
      return
    }
    chunks.push(chunk)
  }
  const data = new URLSearchParams(Buffer.concat(chunks).toString('utf8'))
  const keys = [...data.keys()]
  if (new Set(keys).size === keys.length) return data
}

function redirect(response: ServerResponse, location: string): void {
  response.writeHead(303, { location })
  response.end()
}

export class ComputersPage {
  private readonly oauth: GitHubOAuth
  private readonly accounts: GitHubStore
  private readonly tokens: GitHubTokens
  private readonly pending = new Map<string, Pending>()
  private readonly sessions = new Map<string, Session>()
  private readonly checking = new Set<number>()
  private readonly attempts: number[] = []
  private readonly abort = new AbortController()
  private readonly secure: boolean
  private exchanges = 0
  private recheck: Promise<void> | undefined

  constructor(
    store: Store,
    tokenPath: string,
    private readonly settings: GitHubSettings,
    private readonly log: Log,
    private readonly now = Date.now,
    request = fetch
  ) {
    this.accounts = new GitHubStore(store)
    this.tokens = new GitHubTokens(tokenPath)
    this.tokens.read()
    this.oauth = new GitHubOAuth(settings, request, this.abort.signal)
    this.secure = settings.origin.startsWith('https:')
  }

  listed(computer: number, bots: readonly { id: string; name: string }[]): void {
    this.accounts.listed(computer, bots)
  }

  private cookieName(name: string) {
    return `${this.secure ? '__Host-' : ''}orca_${name}`
  }

  private cookie(request: IncomingMessage, name: string): string {
    const prefix = `${this.cookieName(name)}=`
    const values = request.headers.cookie?.split(';').map((part) => part.trim()).filter((part) => part.startsWith(prefix))
    const value = values?.length === 1 ? values[0]!.slice(prefix.length) : ''
    return ID.test(value) ? value : ''
  }

  private setCookie(response: ServerResponse, name: string, value: string, lifetime: number): void {
    response.appendHeader('set-cookie', `${this.cookieName(name)}=${value}; Path=/; Max-Age=${lifetime / 1000}; HttpOnly; SameSite=Lax${this.secure ? '; Secure' : ''}`)
  }

  private login(request: IncomingMessage, response: ServerResponse, status = 200, message?: string): void {
    const nonce = this.cookie(request, 'github_form') || randomId()
    this.setCookie(response, 'github_form', nonce, FLOW_MS)
    document(response, status, `${message ? `<p role="alert">${escape(message)}</p>` : ''}
      <p>Sign in with GitHub to manage the connector tokens for your computers.</p>
      ${form('sign-in', hash(nonce), '', 'Sign in with GitHub')}`)
  }

  private refused(
    request: IncomingMessage, response: ServerResponse, reason: keyof typeof messages, user?: GitHubUser
  ): void {
    this.audit('github-sign-in-refused', user, { reason })
    const status = reason === 'busy' || reason === 'rate_limit' ? 429 : reason === 'unavailable' ? 503 : 403
    this.login(request, response, status, messages[reason])
  }

  private start(request: IncomingMessage, response: ServerResponse): void {
    const now = this.now()
    this.prune(now)
    while (this.attempts.length && this.attempts[0]! <= now - FLOW_MS) this.attempts.shift()
    const previous = this.cookie(request, 'github_flow')
    if (previous) this.pending.delete(hash(previous))
    if (this.pending.size >= MAX_PENDING || this.attempts.length >= MAX_ATTEMPTS) {
      this.refused(request, response, 'busy')
      return
    }
    this.attempts.push(now)
    const browser = randomId()
    const flow = { state: randomId(), verifier: randomId(), until: now + FLOW_MS }
    this.pending.set(hash(browser), flow)
    this.setCookie(response, 'github_flow', browser, FLOW_MS)
    redirect(response, this.oauth.authorize(flow.state, flow.verifier))
  }

  private async finish(request: IncomingMessage, response: ServerResponse, query: URLSearchParams): Promise<void> {
    const browser = this.cookie(request, 'github_flow')
    const key = hash(browser)
    const flow = this.pending.get(key)
    this.pending.delete(key)
    this.setCookie(response, 'github_flow', '', 0)
    if (!flow || flow.until <= this.now() || query.getAll('state').length !== 1 || !same(query.get('state'), flow.state)) {
      this.refused(request, response, 'state')
      return
    }
    if (query.has('error')) {
      this.refused(request, response, 'declined')
      return
    }
    const code = query.get('code')
    if (query.getAll('code').length !== 1 || !code || !/^[\w-]{1,256}$/.test(code)) {
      this.refused(request, response, 'code')
      return
    }
    if (this.exchanges >= MAX_EXCHANGES) {
      this.refused(request, response, 'busy')
      return
    }
    this.exchanges++
    let user: GitHubUser | undefined
    let locked = false
    try {
      const credential = await this.oauth.exchange(code, flow.verifier, this.now())
      user = await this.oauth.user(credential.token)
      if (this.checking.has(user.id)) {
        this.refused(request, response, 'busy', user)
        return
      }
      this.checking.add(user.id)
      locked = true
      const membership = await this.oauth.membership(credential.token)
      if (membership !== 'active') {
        if (membership === 'inactive' || membership === 'pending') this.suspend(user, membership)
        this.refused(request, response, membership, user)
        return
      }
      this.prune(this.now())
      this.sessions.delete(hash(this.cookie(request, 'session')))
      if (this.sessions.size >= MAX_SESSIONS) {
        this.refused(request, response, 'busy', user)
        return
      }
      for (const computer of this.accounts.signIn(user, credential, this.tokens, this.now())) {
        this.audit('github-token-restored', user, { computer })
      }
      const id = randomId()
      this.sessions.set(hash(id), { owner: user.id, csrf: randomId(), until: this.now() + SESSION_MS })
      this.setCookie(response, 'session', id, SESSION_MS)
      this.setCookie(response, 'github_form', '', 0)
      this.audit('github-signed-in', user)
      redirect(response, COMPUTERS_PATH)
    } catch (error) {
      const reason = error instanceof GitHubRefusal ? error.reason : 'unavailable'
      this.refused(request, response, reason, user)
    } finally {
      if (locked && user) this.checking.delete(user.id)
      this.exchanges--
    }
  }

  private audit(event: string, user?: GitHubUser, facts?: Record<string, string | number>): void {
    this.log(event, { githubId: user?.id, login: user?.login, ...facts })
  }

  private suspend(user: GitHubUser, reason: string): void {
    for (const computer of this.accounts.suspend(user, this.now())) {
      this.audit('github-token-suspended', user, { computer, reason })
    }
    for (const [key, session] of this.sessions) {
      if (session.owner === user.id) this.sessions.delete(key)
    }
  }

  private prune(now: number): void {
    for (const [key, flow] of this.pending) {
      if (flow.until <= now) this.pending.delete(key)
    }
    for (const [key, session] of this.sessions) {
      if (session.until <= now) this.sessions.delete(key)
    }
  }

  /** Called by server upkeep. Limit the work in a pass, and never overlap checks for an account. */
  upkeep(): Promise<void> {
    this.prune(this.now())
    return this.recheck ??= this.checkDue().finally(() => { this.recheck = undefined })
  }

  private async checkDue(): Promise<void> {
    const due = this.accounts.due(this.now())
    if (!due.length) return
    for (const known of due) {
      if (this.abort.signal.aborted) return
      if (this.checking.has(known.id)) continue
      this.checking.add(known.id)
      let user = known
      try {
        const token = await this.accessToken(known)
        const actual = await this.oauth.user(token)
        if (actual.id !== known.id) throw new GitHubRefusal('unavailable')
        user = actual
        const result = await this.oauth.membership(token)
        if (result === 'inactive' || result === 'pending') {
          this.suspend(user, result)
        } else if (result !== 'active') {
          this.audit('github-membership-check-failed', user, { reason: result })
        }
        this.accounts.checked(user, this.now())
      } catch (error) {
        if (this.abort.signal.aborted) return
        const reason = error instanceof GitHubRefusal ? error.reason : 'unavailable'
        if (reason === 'unauthorized') {
          this.suspend(user, reason)
          this.audit('github-authorization-revoked', user)
        } else {
          this.audit('github-membership-check-failed', user, { reason })
          this.accounts.checked(user, this.now())
        }
      } finally {
        this.checking.delete(known.id)
      }
    }
  }

  private async accessToken(user: GitHubUser): Promise<string> {
    const { id } = user
    const credential = this.tokens.read()[id]
    if (!credential) throw new GitHubRefusal('unavailable')
    const { refresh } = credential
    if (!refresh || refresh.accessUntil > this.now() + 60_000) return credential.token

    // GitHub rotates the refresh token. If its answer was lost, retrying the old token can look
    // like revocation. Keep that uncertainty across restarts so an outage cannot suspend a user.
    if (!refresh.uncertain) {
      this.accounts.saveCredential(id, { ...credential, refresh: { ...refresh, uncertain: true } }, this.tokens)
    }
    try {
      const updated = await this.oauth.refresh(refresh.token, this.now())
      this.accounts.saveCredential(id, updated, this.tokens)
      return updated.token
    } catch (error) {
      if (refresh.uncertain && error instanceof GitHubRefusal && error.reason === 'unauthorized') {
        this.audit('github-token-refresh-uncertain', user)
        throw new GitHubRefusal('unavailable')
      }
      throw error
    }
  }

  async stop(): Promise<void> {
    this.abort.abort()
    await this.recheck?.catch(() => undefined)
  }

  async answer(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    response.setHeader('content-security-policy',
      "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' https://github.com")
    response.setHeader('x-frame-options', 'DENY')
    response.setHeader('cache-control', 'no-store')
    response.setHeader('referrer-policy', 'no-referrer')
    response.setHeader('x-content-type-options', 'nosniff')
    if (request.headers.authorization !== undefined) {
      document(response, 401, '<p>Sign in with GitHub in your browser.</p>')
      return
    }
    try {
      if (url.pathname === GITHUB_CALLBACK && request.method === 'GET') {
        await this.finish(request, response, url.searchParams)
        return
      }
      const key = hash(this.cookie(request, 'session'))
      const session = this.sessions.get(key)
      const user = session && session.until > this.now() ? this.accounts.member(session.owner) : undefined
      if (url.pathname === COMPUTERS_PATH && request.method === 'GET') {
        if (session && user && !user.suspended) this.list(response, session, user)
        else this.login(request, response)
        return
      }
      if (url.pathname !== COMPUTERS_PATH || request.method !== 'POST') {
        response.writeHead(405, { allow: url.pathname === COMPUTERS_PATH ? 'GET, POST' : 'GET' })
        response.end()
        return
      }
      if (request.headers.origin !== this.settings.origin) {
        document(response, 403, '<p>Open the computers page on the connector server before submitting a form.</p>')
        return
      }
      const data = await readForm(request, response)
      if (!data) {
        document(response, 400, '<p>This form could not be read.</p>' + back)
        return
      }
      const action = data.get('action')
      if (action === 'sign-in') {
        const nonce = this.cookie(request, 'github_form')
        if (nonce && same(data.get('csrf'), hash(nonce))) {
          this.start(request, response)
          return
        }
      } else {
        // A slow request body can outlast the session or a membership check.
        if (!session || !user || user.suspended || this.sessions.get(key) !== session || session.until <= this.now()) {
          this.login(request, response, 401, 'Sign in to manage your computers.')
          return
        }
        if (same(data.get('csrf'), session.csrf)) {
          if (action === 'sign-out') {
            this.sessions.delete(key)
            this.setCookie(response, 'session', '', 0)
            redirect(response, COMPUTERS_PATH)
          } else {
            this.change(response, session, user, action, data)
          }
          return
        }
      }
      document(response, 403, '<p>This form expired. Open the computers page and try again.</p>' + back)
    } catch {
      this.audit('github-page-error')
      if (!response.destroyed && !response.headersSent) {
        document(response, 500, '<p>The connector could not open this page. Try again later.</p>' + back)
      }
    }
  }

  private list(response: ServerResponse, session: Session, user: GitHubUser, notice = '', status = 200): void {
    const { csrf } = session
    const computers = this.accounts.computers(user.id)
    const bots = this.accounts.bots(user.id)
    document(response, status, `<p>Signed in as ${escape(user.login)}.</p>${form('sign-out', csrf, '', 'Sign out')}
      ${notice}<h2>Add a computer</h2>
      ${form('add', csrf, '<label>Computer name <input name="name" maxlength="64" required></label> ', 'Add computer')}
      ${computers.length ? '' : '<p>You have no computers yet.</p>'}
      ${computers.map((computer) => {
        const { id, name, hostname, seenAt, hash: tokenHash } = computer
        const names = new Map(Object.entries(JSON.parse(computer.botNames) as Record<string, string>))
        const mine = bots.filter((bot) => bot.computerId === id)
        return `<section><h2>${escape(name)}</h2>
          <dl><dt>Host name</dt><dd>${hostname ? escape(hostname) : 'Unknown'}</dd>
          <dt>Last seen (UTC)</dt><dd>${seenAt ? new Date(seenAt).toISOString() : 'Never'}</dd>
          <dt>Bots</dt><dd>${mine.length}</dd><dt>Token</dt><dd>${tokenHash ? 'Issued' : 'Revoked'}</dd></dl>
          ${form('confirm-replace', csrf, hidden('computer', id), tokenHash ? 'Replace token' : 'Issue new token')}
          ${tokenHash ? form('confirm-revoke', csrf, hidden('computer', id), 'Revoke token') : ''}
          ${mine.length ? '<h3>Slack bot names</h3><p>Changes apply to the next Slack app Orca makes.</p><ul>' : ''}
          ${mine.map((bot) => {
            const label = names.get(bot.id)
            const name = bot.slackName ?? slackBotName(label ?? '')
            const input = `<label>Slack name <input name="name" value="${escape(name)}" maxlength="80" required></label> `
            return `<li>${escape(label || bot.id)}${form('name-bot', csrf, hidden('bot', bot.id) + input, 'Save name')}</li>`
          }).join('')}${mine.length ? '</ul>' : ''}
          </section>`
      }).join('')}`)
  }

  private confirmation(csrf: string, action: string, computer: Computer): string {
    // This confirmation applies only to the token displayed when the person chose the action.
    return createHmac('sha256', csrf).update(`${action}:${computer.id}:`).update(computer.hash ?? '').digest('base64url')
  }

  private change(
    response: ServerResponse, session: Session, user: GitHubUser, action: string | null, data: URLSearchParams
  ): void {
    const { csrf } = session
    try {
      if (action === 'add') {
        const name = data.get('name')?.trim() ?? ''
        if (!COMPUTER_NAME.test(name) || !/[\p{L}\p{N}]/u.test(name)) {
          throw new Refused('Use 1–64 letters, numbers, spaces, periods, underscores or hyphens, including a letter or number.')
        }
        const { id, token } = this.accounts.issue(user.id, name)
        this.audit('github-token-issued', user, { computer: id })
        this.showToken(response, token)
        return
      }
      if (action === 'name-bot') {
        const id = data.get('bot') ?? ''
        const name = data.get('name') ?? ''
        if (!validSlackBotName(name)) {
          throw new Refused('Use up to 80 Latin letters, digits, spaces, hyphens, underscores or periods, with a letter or digit in the first 21 characters.')
        }
        if (!this.accounts.nameBot(user.id, id, name)) throw new Refused('That bot is not on one of your computers.')
        redirect(response, COMPUTERS_PATH)
        return
      }
      const id = Number(data.get('computer'))
      if (action === 'confirm-replace' || action === 'confirm-revoke') {
        const computer = this.accounts.computers(user.id).find((row) => row.id === id)
        if (!computer) throw new Refused('That computer is not in your list.')
        const next = action === 'confirm-replace' ? 'replace' : 'revoke'
        const consequence = computer.hash
          ? 'The current token will stop working immediately. Orca and its bots on this computer will stop receiving messages until you enter a working token.'
          : 'This computer needs the new token in Orca before its bots can receive messages.'
        document(response, 200, `<h2>${next === 'replace' ? (computer.hash ? 'Replace' : 'Issue') : 'Revoke'} token for ${escape(computer.name)}?</h2>
          <p>${consequence}</p>${form(next, csrf, hidden('computer', id) + hidden('confirm', this.confirmation(csrf, next, computer)),
            next === 'replace' ? (computer.hash ? 'Replace token' : 'Issue new token') : 'Revoke token')}${back}`)
        return
      }
      if (action === 'replace' || action === 'revoke') {
        const { token, hadToken } = this.accounts.changeToken(user.id, id, action === 'replace', (computer) =>
          same(data.get('confirm'), this.confirmation(csrf, action, computer)))
        const event = token ? (hadToken ? 'github-token-replaced' : 'github-token-issued') : 'github-token-revoked'
        this.audit(event, user, { computer: id })
        if (token) this.showToken(response, token)
        else redirect(response, COMPUTERS_PATH)
        return
      }
      throw new Refused('Choose an action on the computers page.')
    } catch (error) {
      if (!(error instanceof Refused)) throw error
      this.list(response, session, user, `<p role="alert">${escape(error.message)}</p>`, 400)
    }
  }

  private showToken(response: ServerResponse, token: string): void {
    document(response, 200, `<h2>Computer token</h2><p>Copy this token now. It is shown only once.</p>
      <dl><dt>Server address</dt><dd><code>${escape(this.settings.origin)}</code></dd>
      <dt>Token</dt><dd><code>${escape(token)}</code></dd></dl>
      <p>In Orca, open Settings → Bots → Your own connector server, enable it, enter the server address and token, then save and restart Orca.</p>${back}`)
  }
}
