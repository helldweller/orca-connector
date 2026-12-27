// Slack's Web API, as far as a bot needs it. Only SlackError.facts is for logs.

const TIMEOUT_MS = 15_000
// No timer runs much longer.
const MAX_RETRY_AFTER_MS = 24 * 60 * 60_000

// Slack says of these that part of the call may have gone through.
const UNSURE = new Set(['internal_error', 'fatal_error', 'service_unavailable', 'request_timeout'])
const TOKEN_ERRORS = new Set([
  'account_inactive',
  'invalid_auth',
  'not_allowed_token_type',
  'not_authed',
  'token_expired',
  'token_revoked',
  'team_access_not_granted'
])

export class SlackError extends Error {
  constructor(
    readonly method: string,
    readonly code: string,
    /** The call may have gone through, or would if made again; otherwise Slack refused it. */
    readonly unsure: boolean,
    /** Slack takes the method again after this. */
    readonly retryMs = 0,
    /** The permissions Slack says the app lacks. */
    readonly needed?: string,
    /** What Slack finds wrong with a manifest, and where in it. It may quote it, so it isn't for the log. */
    readonly problems: readonly string[] = [],
    private readonly manifestFacts?: { pointers?: string; responseFields?: string }
  ) {
    super(`${method}: ${code}`)
  }

  /** What the log may say of it. */
  get facts() {
    return { method: this.method, code: this.code, needed: this.needed, ...this.manifestFacts }
  }

  /** No call can work until someone sees to the token. */
  get badToken(): boolean {
    return TOKEN_ERRORS.has(this.code)
  }
}

/** With what the response's headers say: `scopes`, and `slackNow`, the time by Slack's clock. */
export type SlackAnswer = Record<string, any>
export type SlackCall = (
  method: string,
  args?: Record<string, string | number | boolean | undefined> | FormData
) => Promise<SlackAnswer>

/** How a call says who makes it: a token, an app by its secret, or null for a method that asks no one. */
export type Credentials = string | { clientId: string; clientSecret: string } | null

/**
 * Calls with one token. A rate limit, which is per method, comes back as an error at once: whoever calls
 * must look again whether the call should still be made once it is over. Until then the method isn't tried.
 */
export function slackApi(
  credentials: Credentials,
  options: { url: string; signal?: AbortSignal; onLimit?: (method: string, ms: number) => void }
): SlackCall {
  const { url, signal, onLimit } = options
  const authorization =
    credentials === null || typeof credentials === 'string'
      ? credentials && `Bearer ${credentials}`
      : `Basic ${Buffer.from(`${credentials.clientId}:${credentials.clientSecret}`).toString('base64')}`
  const limitedUntil = new Map<string, number>()
  return async (method, args = {}) => {
    const left = (limitedUntil.get(method) ?? 0) - performance.now()
    if (left > 0) {
      throw new SlackError(method, 'ratelimited', false, left)
    }
    let body: URLSearchParams | FormData
    if (args instanceof FormData) {
      body = args
    } else {
      body = new URLSearchParams()
      for (const [name, value] of Object.entries(args)) {
        if (value !== undefined) {
          body.set(name, String(value))
        }
      }
    }
    const timeout = AbortSignal.timeout(TIMEOUT_MS)
    let response: Response
    let answer: SlackAnswer
    try {
      response = await fetch(new URL(method, url), {
        method: 'POST',
        headers: authorization ? { authorization } : {},
        body,
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout
      })
      answer = (await response.json().catch(() => ({}))) as SlackAnswer
    } catch {
      throw new SlackError(method, signal?.aborted ? 'stopped' : 'unreachable', true)
    }
    if (response.status === 429 || answer.error === 'ratelimited' || answer.error === 'rate_limited') {
      const after = Number(response.headers.get('retry-after'))
      const seconds = after > 0 ? after : 1
      const ms = Math.min(seconds * 1000, MAX_RETRY_AFTER_MS)
      onLimit?.(method, ms)
      limitedUntil.set(method, performance.now() + ms)
      throw new SlackError(method, 'ratelimited', false, ms)
    }
    if (answer.ok === true) {
      const scopes = response.headers.get('x-oauth-scopes')
      const slackNow = Date.parse(response.headers.get('date') ?? '')
      return {
        ...answer,
        ...(scopes === null ? {} : { scopes: scopes.split(/\s*,\s*/) }),
        ...(slackNow ? { slackNow } : {})
      }
    }
    // Only what looks like a code, as below.
    const code =
      typeof answer.error !== 'string' ? `http_${response.status}` : /^\w{1,64}$/.test(answer.error) ? answer.error : 'unknown_error'
    const unsure = response.status >= 500 || UNSURE.has(code) || !answer.error
    const needed = scopeNames(answer.needed)
    if (method.startsWith('apps.manifest.')) {
      const { problems, pointers } = manifestProblems(answer.errors, answer.response_metadata?.messages)
      const responseFields = problems.length ? undefined : Object.keys(answer).filter((key) => /^[a-z][a-z0-9_]{0,63}$/.test(key))
      throw new SlackError(method, code, unsure, 0, needed, problems, {
        ...(pointers.length ? { pointers: pointers.join(',') } : {}),
        ...(responseFields ? { responseFields: responseFields.join(',') } : {})
      })
    }
    throw new SlackError(method, code, unsure, 0, needed)
  }
}

/** Only what looks like permissions, so nothing else Slack might put there reaches the log. */
function scopeNames(needed: unknown): string | undefined {
  const names = String(needed ?? '').split(',')
  return names.filter((name) => /^[a-z_.]{1,40}:[a-z_.:]{1,40}$/.test(name)).slice(0, 10).join(',') || undefined
}

/** Messages can quote the manifest. Log only separate pointers shaped like manifest keys and indexes. */
function manifestProblems(errors: unknown, messages: unknown) {
  const problems: string[] = []
  const pointers = new Set<string>()
  for (const source of [errors, messages]) {
    const entries: unknown[] = Array.isArray(source) ? source : [source]
    for (const entry of entries) {
      const { message, pointer } = (entry ?? {}) as { message?: unknown; pointer?: unknown }
      const text = typeof entry === 'string' ? entry.trim() : typeof message === 'string' ? message.trim() : ''
      const where = typeof pointer === 'string' && pointer.length <= 160 && /^(?:\/(?:[a-z_][a-z0-9_]*|[0-9]+))+$/.test(pointer)
        ? pointer
        : undefined
      if (where && pointers.size < 5) {
        pointers.add(where)
      }
      if (text && problems.length < 5) {
        problems.push(where ? `${where}: ${text}` : text)
      }
    }
  }
  return { problems, pointers: [...pointers] }
}
