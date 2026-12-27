import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Refused } from '../store/store.js'

export const COMPUTERS_PATH = '/computers'
export const GITHUB_CALLBACK = '/github/oauth/callback'
export const GITHUB_LOGIN = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i
export const OAUTH_TOKEN = /^[\w.-]{1,512}$/

export type GitHubSettings = { clientId: string; clientSecret: string; orgs: string[]; origin: string }
export type GitHubUser = { id: number; login: string }
export type GitHubCredential = {
  token: string
  refresh?: { token: string; accessUntil: number; uncertain?: true }
}
export type Organization = { login: string; id: number }
type ApiProblem = 'approval' | 'sso' | 'rate_limit' | 'unavailable' | 'unauthorized'
type Problem = ApiProblem | 'organization' | 'code' | 'scope'
/** GitHub's exact word that the person may not come in. Every other answer but `active` concludes nothing. */
export type Denied = 'inactive' | 'pending' | 'role'
/** One organization's answer. `id` is the organization this server knows by that name, or the one that
 *  answered if it knows none; `found` is a different one that has the name now. */
export type Membership = {
  result: 'active' | Denied | ApiProblem | 'organization'
  org: string
  id?: number | undefined
  found?: number
}

export class GitHubRefusal extends Error {
  constructor(readonly reason: Problem) {
    super(reason)
  }
}

export function githubSettings(
  clientId: string | undefined,
  orgs: string[] | undefined,
  publicUrl: string | undefined,
  env = process.env
): GitHubSettings | undefined {
  const secret = env.ORCA_CONNECTOR_GITHUB_CLIENT_SECRET
  const file = env.ORCA_CONNECTOR_GITHUB_CLIENT_SECRET_FILE
  if ([clientId, orgs, secret, file].every((value) => value === undefined)) return

  if (secret !== undefined && file !== undefined) {
    throw new Refused('Set only one GitHub client secret source.')
  }
  if (!clientId?.trim() || !orgs?.length || (secret === undefined && !file)) {
    throw new Refused('GitHub sign-in needs a client ID, a client secret and at least one organization.')
  }
  const distinct = [...new Set(orgs.map((org) => org.trim().toLowerCase()))]
  if (distinct.some((org) => !GITHUB_LOGIN.test(org))) {
    throw new Refused('Provide valid GitHub organization names.')
  }
  const url = URL.parse(publicUrl ?? '')
  if (!url || (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === 'localhost')) ||
      url.pathname !== '/' || url.href !== `${url.origin}/`) {
    throw new Refused('GitHub sign-in needs --public-url set to an HTTPS origin or http://localhost.')
  }
  let clientSecret: string
  try {
    clientSecret = (file ? readFileSync(file, 'utf8') : secret ?? '').trim()
  } catch {
    throw new Refused('Cannot read the GitHub client secret file.')
  }
  if (!clientSecret) throw new Refused('The GitHub client secret is empty.')
  return { clientId: clientId.trim(), clientSecret, orgs: distinct, origin: url.origin }
}

type Json = Record<string, unknown>

class GitHubApi {
  constructor(private readonly request: typeof fetch, private readonly signal?: AbortSignal) {}

  async read(url: string, token?: string, body?: URLSearchParams): Promise<{ response: Response; json: Json }> {
    const timeout = AbortSignal.timeout(5_000)
    try {
      const response = await this.request(url, {
        method: body ? 'POST' : 'GET',
        body,
        redirect: 'error',
        signal: this.signal ? AbortSignal.any([timeout, this.signal]) : timeout,
        headers: {
          accept: body ? 'application/json' : 'application/vnd.github+json',
          ...(body ? {} : { 'x-github-api-version': '2026-03-10' }),
          ...(token ? { authorization: `Bearer ${token}` } : {})
        }
      })
      const parsed: unknown = await response.json().catch(() => undefined)
      const json = (parsed && typeof parsed === 'object' ? parsed : {}) as Json
      return { response, json }
    } catch {
      // Fetch errors can include the request, including credentials.
      throw new GitHubRefusal('unavailable')
    }
  }

  get(path: string, token?: string) {
    return this.read(`https://api.github.com${path}`, token)
  }
}

function apiProblem(response: Response, json: Json): ApiProblem {
  const message = typeof json.message === 'string' ? json.message : ''
  if (response.status === 401) return 'unauthorized'
  if (response.status === 429 || (response.status === 403 && (
    response.headers.has('retry-after') || response.headers.get('x-ratelimit-remaining') === '0' ||
    /rate limit/i.test(message)
  ))) return 'rate_limit'
  if (response.headers.get('x-github-sso')?.startsWith('required') || /SAML enforcement/i.test(message)) return 'sso'
  if ((response.status === 403 || response.status === 404) &&
      /OAuth App access restrictions|OAuth app.*(?:blocked|not approved)/i.test(message)) return 'approval'
  return 'unavailable'
}

function includesScope(scopes: unknown): boolean {
  return typeof scopes === 'string' && scopes.split(/[,\s]+/).includes('read:org')
}

function credential(json: Json, now: number): GitHubCredential {
  if (typeof json.access_token !== 'string' || !OAUTH_TOKEN.test(json.access_token) || json.token_type !== 'bearer') {
    throw new GitHubRefusal('unavailable')
  }
  if (!includesScope(json.scope)) throw new GitHubRefusal('scope')
  if (json.expires_in === undefined && json.refresh_token === undefined) return { token: json.access_token }
  const { expires_in: seconds, refresh_token: refresh } = json
  if (typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || seconds <= 0 ||
      typeof refresh !== 'string' || !OAUTH_TOKEN.test(refresh)) {
    throw new GitHubRefusal('unavailable')
  }
  return { token: json.access_token, refresh: { token: refresh, accessUntil: now + seconds * 1000 } }
}

function account(value: unknown): { id: number; login: string } {
  const { id, login } = (value ?? {}) as Json
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 ||
      typeof login !== 'string' || !GITHUB_LOGIN.test(login)) {
    throw new GitHubRefusal('unavailable')
  }
  return { id, login }
}

function identity(json: Json): GitHubUser {
  if (json.type !== 'User') throw new GitHubRefusal('unavailable')
  return account(json)
}

async function lookup(path: string, login: string, read: (json: Json) => GitHubUser, request: typeof fetch) {
  const { response, json } = await new GitHubApi(request).get(`${path}/${login}`)
  if (!response.ok) throw new GitHubRefusal(apiProblem(response, json))
  const found = read(json)
  if (found.login.toLowerCase() !== login.toLowerCase()) throw new GitHubRefusal('unavailable')
  return found
}

/** Resolve the administrator's exact login at assignment time. GitHub redirects renamed logins. */
export async function lookupGitHubUser(login: string, request = fetch): Promise<GitHubUser> {
  if (!GITHUB_LOGIN.test(login)) throw new Refused('Provide a GitHub login.')
  return lookup('/users', login, identity, request)
}

/** The organization that has this name now, for an administrator who accepts it. */
export async function lookupGitHubOrg(login: string, request = fetch): Promise<Organization> {
  if (!GITHUB_LOGIN.test(login)) throw new Refused('Provide a GitHub organization name.')
  return lookup('/orgs', login, account, request)
}

export class GitHubOAuth {
  private readonly api: GitHubApi

  constructor(readonly settings: GitHubSettings, request = fetch, signal?: AbortSignal) {
    this.api = new GitHubApi(request, signal)
  }

  authorize(state: string, verifier: string): string {
    const query = new URLSearchParams({
      client_id: this.settings.clientId,
      redirect_uri: `${this.settings.origin}${GITHUB_CALLBACK}`,
      scope: 'read:org',
      state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256'
    })
    return `https://github.com/login/oauth/authorize?${query}`
  }

  async exchange(code: string, verifier: string, now: number): Promise<GitHubCredential> {
    const { response, json } = await this.api.read('https://github.com/login/oauth/access_token', undefined,
      new URLSearchParams({
        client_id: this.settings.clientId,
        client_secret: this.settings.clientSecret,
        code,
        code_verifier: verifier,
        redirect_uri: `${this.settings.origin}${GITHUB_CALLBACK}`
      })
    )
    if (json.error === 'bad_verification_code') throw new GitHubRefusal('code')
    if (!response.ok) throw new GitHubRefusal(apiProblem(response, json))
    return credential(json, now)
  }

  async refresh(token: string, now: number): Promise<GitHubCredential> {
    const { response, json } = await this.api.read('https://github.com/login/oauth/access_token', undefined,
      new URLSearchParams({
        client_id: this.settings.clientId,
        client_secret: this.settings.clientSecret,
        grant_type: 'refresh_token',
        refresh_token: token
      })
    )
    if ((response.ok || response.status === 400) && json.error === 'bad_refresh_token') {
      throw new GitHubRefusal('unauthorized')
    }
    if (!response.ok) {
      const problem = apiProblem(response, json)
      // Here a bare 401 could be an invalid client secret rather than a user's revoked authorization.
      throw new GitHubRefusal(problem === 'unauthorized' ? 'unavailable' : problem)
    }
    const updated = credential(json, now)
    if (!updated.refresh) throw new GitHubRefusal('unavailable')
    return updated
  }

  async user(token: string): Promise<GitHubUser> {
    const { response, json } = await this.api.get('/user', token)
    if (!response.ok) throw new GitHubRefusal(apiProblem(response, json))
    const scopes = response.headers.get('x-oauth-scopes')
    if (scopes !== null && !includesScope(scopes)) throw new GitHubRefusal('scope')
    return identity(json)
  }

  /**
   * `known`: the organizations' numeric ids, by name. `admittedBy`: the one that let this person in. Its own
   * answer counts, whatever the others say: one that can't be asked must not hide that the person left.
   */
  async membership(token: string, known: ReadonlyMap<string, number>, admittedBy?: number | null): Promise<Membership> {
    const answers: Membership[] = []
    for (const org of this.settings.orgs) {
      const id = known.get(org)
      const answer = await this.inOrg(token, org, id).catch((): Membership => ({ result: 'unavailable', org, id }))
      if (answer.result === 'active') return answer
      answers.push(answer)
    }
    const theirs = answers.find(({ id }) => id !== undefined && id === admittedBy)
    if (theirs) return theirs
    // An uncertain answer means we cannot conclude that the person is in none of them.
    const order = ['organization', 'approval', 'sso', 'rate_limit', 'unavailable', 'unauthorized', 'pending', 'role', 'inactive']
    return answers.sort((left, right) => order.indexOf(left.result) - order.indexOf(right.result))[0]!
  }

  private async inOrg(token: string, org: string, known: number | undefined): Promise<Membership> {
    // The name may have passed to another organization, whose answers say nothing about this one's people.
    const from = (organization: unknown, result: Membership['result']): Membership => {
      const { id } = account(organization)
      return known !== undefined && id !== known ? { result: 'organization', org, id: known, found: id } : { result, org, id }
    }
    const { response, json } = await this.api.get(`/user/memberships/orgs/${org}`, token)
    if (response.ok) {
      const { state, role, organization } = json
      if (state === 'pending') return from(organization, 'pending')
      if (state !== 'active' || typeof role !== 'string') return { result: 'unavailable', org, id: known }
      // A billing manager is active too.
      return from(organization, role === 'admin' || role === 'member' ? 'active' : 'role')
    }
    const result = apiProblem(response, json)
    if (response.status !== 404 || result !== 'unavailable' || json.message !== 'Not Found') {
      return { result, org, id: known }
    }
    // GitHub documents a 404 for nonmembers. Check for an organization access restriction as well:
    // GitHub can hide a resource from an OAuth app that the organization has blocked.
    const probe = await this.api.get(`/orgs/${org}`, token)
    return probe.response.ok
      ? from(probe.json, 'inactive')
      : { result: apiProblem(probe.response, probe.json), org, id: known }
  }
}
