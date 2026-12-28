import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'

export const GITHUB_ORIGIN = 'https://connector.example.com'
export const GITHUB_ID = 'example-client'
export const GITHUB_SECRET = 'example-secret'
export const GITHUB_ORG = 'example-org'

type Membership = 'active' | 'billing' | 'pending' | 'absent' | 'approval' | 'hidden' | 'sso' | 'unauthorized' | 'rate_limit' | 'error' | 'network'
type Person = {
  id: number; login: string; token: string; revoked: boolean; orgs: Map<string, Membership>
  refresh?: { token: string; sequence: number; loseResponse?: true }
}
type Code = { person: Person; challenge: string }

export class FakeGitHub {
  readonly people = new Map<number, Person>()
  readonly codes = new Map<string, Code>()
  readonly calls: string[] = []
  readonly orgIds = new Map([[GITHUB_ORG, 1000], ['example-other', 1001]])
  /** Holds back the answer to a sign-in code. */
  gate: Promise<void> | undefined
  private readonly server = createServer(async (request, response) => {
    try {
      const { status, body, headers } = await this.answer(request)
      response.writeHead(status, { 'content-type': 'application/json', ...headers })
      response.end(JSON.stringify(body))
    } catch {
      response.writeHead(500).end()
    }
  })

  async start() {
    await new Promise<void>((done) => this.server.listen(0, '127.0.0.1', done))
    return this
  }

  stop() {
    this.server.closeAllConnections()
    return new Promise<void>((done) => this.server.close(() => done()))
  }

  get origin(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
  }

  add(id: number, login: string, membership: Membership = 'active', org = GITHUB_ORG): Person {
    const person = { id, login, token: `gho_example_${id}`, revoked: false, orgs: new Map([[org, membership]]) }
    this.people.set(id, person)
    return person
  }

  expiring(person: Person): void {
    person.refresh = { token: `ghr_example_${person.id}_0`, sequence: 0 }
  }

  /** For a command in a process of its own, to load before it: GitHub's public lookups under `path` come here. */
  asModule(path: string): string {
    return `data:text/javascript,${encodeURIComponent(`
      const realFetch = globalThis.fetch
      globalThis.fetch = (input, options) => {
        const url = new URL(input)
        if (url.origin !== 'https://api.github.com' || !url.pathname.startsWith('${path}')) throw new Error('unexpected URL')
        return realFetch('${this.origin}' + url.pathname, options)
      }
    `)}`
  }

  /** Takes GitHub's authorization URL. Optionally issue a code for a different PKCE challenge. */
  approve(address: string, person: Person, challenge?: string): URL {
    const url = new URL(address)
    assert.equal(url.origin + url.pathname, 'https://github.com/login/oauth/authorize')
    assert.equal(url.searchParams.get('scope'), 'read:org')
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
    assert.equal(url.searchParams.get('client_id'), GITHUB_ID)
    assert.match(url.searchParams.get('code_challenge')!, /^[\w-]{43}$/)
    const code = randomBytes(16).toString('hex')
    this.codes.set(code, { person, challenge: challenge ?? url.searchParams.get('code_challenge')! })
    const callback = new URL(url.searchParams.get('redirect_uri')!)
    assert.equal(callback.pathname, '/github/oauth/callback')
    callback.searchParams.set('state', url.searchParams.get('state')!)
    callback.searchParams.set('code', code)
    return callback
  }

  fetch: typeof fetch = async (input, init) => {
    assert.equal(typeof input, 'string')
    const url = new URL(input as string)
    assert.ok(url.origin === 'https://github.com' || url.origin === 'https://api.github.com')
    this.calls.push(`${init?.method ?? 'GET'} ${url.pathname}`)
    const token = new Headers(init?.headers).get('authorization')
    const person = [...this.people.values()].find((user) => token === `Bearer ${user.token}`)
    if (url.pathname.startsWith('/user/memberships/orgs/') && person?.orgs.get(url.pathname.split('/').at(-1)!) === 'network') {
      throw new Error('test network failure')
    }
    return fetch(`${this.origin}${url.pathname}${url.search}`, init)
  }

  private async answer(request: IncomingMessage): Promise<{
    status: number; body: object; headers?: Record<string, string>
  }> {
    const path = request.url ?? ''
    const json = (status: number, body: object) => ({ status, body })
    const asGitHubUser = ({ id, login }: Person) => ({ id, login, type: 'User' })
    if (path === '/login/oauth/access_token' && request.method === 'POST') {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk as Buffer)
      const fields = new URLSearchParams(Buffer.concat(chunks).toString())
      assert.equal(fields.get('client_id'), GITHUB_ID)
      assert.equal(fields.get('client_secret'), GITHUB_SECRET)
      const credential = (person: Person) => ({
        access_token: person.token, scope: 'read:org', token_type: 'bearer',
        ...(person.refresh ? { expires_in: 28_800, refresh_token: person.refresh.token } : {})
      })
      if (fields.get('grant_type') === 'refresh_token') {
        const person = [...this.people.values()].find((user) => user.refresh?.token === fields.get('refresh_token'))
        if (!person?.refresh || person.revoked) return json(200, { error: 'bad_refresh_token' })
        person.refresh.sequence++
        person.token = `gho_example_${person.id}_${person.refresh.sequence}`
        person.refresh.token = `ghr_example_${person.id}_${person.refresh.sequence}`
        return person.refresh.loseResponse ? json(503, {}) : json(200, credential(person))
      }
      assert.match(fields.get('redirect_uri')!, /^https?:\/\/[^/]+\/github\/oauth\/callback$/)
      const code = fields.get('code')!
      await this.gate
      const known = this.codes.get(code)
      this.codes.delete(code)
      const verifier = fields.get('code_verifier')!
      if (!known || createHash('sha256').update(verifier).digest('base64url') !== known.challenge) {
        return json(200, { error: 'bad_verification_code' })
      }
      known.person.revoked = false
      return json(200, credential(known.person))
    }
    if (path.startsWith('/users/')) {
      const login = path.slice('/users/'.length).toLowerCase()
      const person = [...this.people.values()].find((user) => user.login.toLowerCase() === login)
      return person ? json(200, asGitHubUser(person)) : json(404, {})
    }
    const org = path.split('/').at(-1)!.toLowerCase()
    const organization = { login: org, id: this.orgIds.get(org) }
    if (path.startsWith('/orgs/') && !request.headers.authorization) {
      return organization.id ? json(200, organization) : json(404, { message: 'Not Found' })
    }
    const person = [...this.people.values()].find((user) => request.headers.authorization === `Bearer ${user.token}`)
    if (!person || person.revoked) return json(401, {})
    if (path === '/user') return { ...json(200, asGitHubUser(person)), headers: { 'x-oauth-scopes': 'read:org' } }
    const membership = person.orgs.get(org) ?? 'absent'
    if (membership === 'approval' || (membership === 'hidden' && path.startsWith('/orgs/'))) {
      return json(403, { message: 'The organization has enabled OAuth App access restrictions.' })
    }
    if (membership === 'sso') return { ...json(403, {}), headers: { 'x-github-sso': 'required' } }
    if (membership === 'unauthorized') return json(401, {})
    if (membership === 'rate_limit') return { ...json(403, {}), headers: { 'x-ratelimit-remaining': '0' } }
    if (membership === 'error') return json(503, {})
    if (path.startsWith('/orgs/')) return json(200, organization)
    if (membership === 'active' || membership === 'pending') return json(200, { state: membership, role: 'member', organization })
    if (membership === 'billing') return json(200, { state: 'active', role: 'billing_manager', organization })
    return json(404, { message: 'Not Found' })
  }
}
