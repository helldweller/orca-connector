// The connector routes an Orca computer calls. Its client retries whatever it can't read and never gives
// up, so each answer's exact shape matters: 204 with no body for acks and events, and a bare 404 (no
// JSON) for a feature this server doesn't have.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import { z } from 'zod'
import { ConnectorActionRequestSchema } from '../contract/action-messages.js'
import { CONNECTOR_LIMITS } from '../contract/connector-limits.js'
import { ConnectorAcksRequestSchema } from '../contract/delivery-messages.js'
import { ConnectorReplyRequestSchema } from '../contract/event-messages.js'
import { ConnectorBotSchema } from '../contract/hello-messages.js'
import { ConnectorBotSlackAppRequestSchema } from '../contract/slack-bot-messages.js'
import { SequenceSchema } from '../contract/wire-scalars.js'
import { COMPUTERS_PATH, GITHUB_CALLBACK } from '../github/client.js'
import type { ComputersPage } from '../github/page.js'
import { act, findMembers } from '../slack/actions.js'
import { SlackError } from '../slack/api.js'
import { AVATAR_REQUEST_BYTES, readAvatar } from '../slack/avatar.js'
import type { SlackBot } from '../slack/bot.js'
import type { SlackConnect } from '../slack/connect.js'
import { TEST_TEAM_ID, testAppId, testBotUserId, type Bot, type Store } from '../store/store.js'
import { readEvents } from './events.js'

// What this server takes beyond the base contract. Orca sends or offers nothing that isn't listed.
//   threads.owner   a chat deleted in Orca frees its conversation, and the next message starts a new one
//   answers.long    answers up to 32 KB
//   replies.outbox  answers come as reply events, tied to the messages they answer
//   actions         `orca slack`; what it can't do is refused in words
//   places          `orca bot connectors` lists where the bot is and who may ask it
const FEATURES = ['threads.owner', 'answers.long', 'replies.outbox', 'actions', 'places']

const Hello = z.object({
  v: z.literal(1),
  orcaVersion: z.string().max(64),
  hostName: z.string().catch(''),
  platform: z.string().catch(''),
  runtime: z.string().catch(''),
  bots: z.array(z.unknown()).max(CONNECTOR_LIMITS.maxHelloBots).optional()
})
// Bounds on one request's work, all above what Orca v1.4.321 sends: 100 acks, and as many events as fit
// in 1 MB, where the smallest it queues without bound takes about 230 bytes. A batch over its bound gets
// 413, which Orca answers by sending the first half, so even a larger one would get through.
const MAX_ACKS = 1_000
const MAX_EVENTS = 5_000
// Orca puts no bound on what an agent posts. This holds a 32 KB answer with thirty review notes folded in.
const MAX_REPLY_BYTES = 128 * 1024
const STOP_GRACE_MS = 3_000
// Refused computers whose refusal is kept, the latest ones.
const MAX_IN_USE = 100

const HelloBot = ConnectorBotSchema.pick({ id: true, agent: true, members: true }).extend({
  name: z.string().catch(''),
  botPurpose: ConnectorBotSchema.shape.botPurpose.catch(undefined)
})
const Poll = z.object({ v: z.literal(1), helloRev: SequenceSchema })
const Acks = Poll.extend({ acks: z.array(z.unknown()) })
const Ack = ConnectorAcksRequestSchema.shape.acks.element
const Events = z.object({
  v: z.union([z.literal(1), z.literal(2)]),
  helloRev: SequenceSchema,
  seq: SequenceSchema,
  events: z.array(z.unknown())
})
const Action = z.object({ v: z.literal(1), botId: z.string(), verb: z.string() })

export type Log = (event: string, facts: Record<string, string | number | undefined>) => void

export type ConnectorServerOptions = {
  store: Store
  log: Log
  /** Where a browser reaches this server; Orca opens a page there to finish Connect Slack. */
  publicUrl: () => string
  /** The bots that run in Slack. */
  slackBot?: (botId: string) => SlackBot | undefined
  /** Connect Slack in Orca, from the configuration token to the installed app. */
  connect?: SlackConnect
  computersPage?: ComputersPage
  holdMs?: number
  tickMs?: number
  now?: () => number
}

export type Answer = { status: number; body?: unknown }
export const NO_CONTENT: Answer = { status: 204 }
const NO_SUCH_ROUTE: Answer = { status: 404 }
export const refusal = (status: number, error: string): Answer => ({ status, body: { error } })
// Orca shows its owner a refusal only when it comes with words.
const INVALID_TOKEN: Answer = {
  status: 401,
  body: {
    error: 'invalid_token',
    message: 'This connector server does not accept this token. It may have been revoked.'
  }
}
export const INVALID = refusal(400, 'invalid_request')
const TOO_LARGE = refusal(413, 'request_too_large')
const HELLO_REQUIRED = refusal(409, 'hello_required')
export const UNKNOWN_BOT = refusal(404, 'unknown_bot')

/** Where Slack sends the owner back to. The one route that acts without a computer's token. */
export const CALLBACK_PATH = '/slack/oauth/callback'

const CONNECTED_PAGE = `<!doctype html><meta charset="utf-8"><title>Connected</title>
<p>This bot is connected to your connector server. You can close this page and go back to Orca.</p>`

export function createConnectorServer(options: ConnectorServerOptions): {
  server: Server
  /** Answers held polls and stops taking requests, dropping any still unfinished after 3 seconds. */
  stop: () => Promise<void>
} {
  const { store, log, publicUrl, slackBot, connect, computersPage, now = Date.now, tickMs = 250 } = options
  const holdMs = options.holdMs ?? CONNECTOR_LIMITS.initialPollHoldMs
  let stopping = false
  // Orca holds one poll at a time, so a computer's newer poll means it gave the older one up.
  const held = new Map<number, AbortController>()
  // Hellos refused since another computer uses the token, by computer and host: what was said, and of which bots.
  const inUse = new Map<string, { by: string; bots: Set<string>; answer: Answer }>()

  const hello = (computer: number, epoch: number, body: unknown): Answer => store.tx(() => {
    if (store.tokenEpoch(computer) !== epoch) return INVALID_TOKEN
    const said = Hello.safeParse(body)
    if (!said.success) {
      return INVALID
    }
    const { bots, orcaVersion, hostName, platform, runtime } = said.data
    const host = JSON.stringify([hostName, platform, runtime].map((part) => part.slice(0, 64)))
    // An unreadable bot counts as not listed, so no one can wake it.
    const read = bots?.flatMap((bot) => HelloBot.safeParse(bot).data ?? [])
    const other = store.otherHost(computer, read, now(), host)
    const key = `${computer} ${epoch} ${host}`
    if (other) {
      const answer = tokenInUse(other)
      // Orca tries again every 30 seconds.
      if (inUse.get(key)?.by !== other.host) {
        log('token-in-use', { computer, name: other.computer, usedBy: nameOf(other.host), refused: nameOf(host) })
      }
      inUse.delete(key)
      inUse.set(key, { by: other.host, bots: new Set(read?.map(({ id }) => id)), answer })
      if (inUse.size > MAX_IN_USE) {
        inUse.delete(inUse.keys().next().value!)
      }
      return answer
    }
    // Not refused any more, under whatever name.
    for (const [refused, { bots: theirs }] of inUse) {
      if (refused === key || read?.some(({ id }) => theirs.has(id))) {
        inUse.delete(refused)
      }
    }
    const helloRev = store.hello(computer, read, now(), host)
    if (read) {
      computersPage?.listed(computer, read)
      connect?.listed(computer, read)
    }
    log('hello', { computer, helloRev, orcaVersion, bots: read?.length })
    return { status: 200, body: { helloRev, features: FEATURES } }
  })

  // ponytail: each held poll asks the database every 250 ms, which also sees messages the CLI queued,
  // ended leases and new hellos. Wake polls directly if this ever serves hundreds of computers.
  const poll = async (computer: number, body: unknown, response: ServerResponse): Promise<Answer> => {
    const asked = Poll.safeParse(body)
    if (!asked.success) {
      return INVALID
    }
    const answer = (more: object): Answer => ({
      status: 200,
      body: { v: 1, serverNow: now(), holdMs, deliveries: [], ...more }
    })
    const until = performance.now() + holdMs
    store.seen(computer, now())
    const mine = new AbortController()
    try {
      // A computer that hung up must not be handed work.
      while (!response.destroyed && !mine.signal.aborted) {
        const work = store.poll(computer, asked.data.helloRev, now())
        if (!work) {
          return HELLO_REQUIRED
        }
        const { unsettled, deliveries } = work
        if (unsettled.length || deliveries.length) {
          for (const { deliveryId, kind } of deliveries) {
            log('delivery', { computer, deliveryId, kind })
          }
          return answer({
            deliveries,
            unsettled: unsettled.map(([deliveryId, externalId]) => ({
              deliveryId,
              conversation: { source: 'slack', externalId }
            }))
          })
        }
        if (stopping) {
          return answer({ control: { reconnect: true } })
        }
        if (performance.now() >= until) {
          break
        }
        if (held.get(computer) !== mine) {
          held.get(computer)?.abort()
          held.set(computer, mine)
        }
        await sleep(tickMs, undefined, { signal: mine.signal }).catch(() => {})
      }
      // Were it still listening after all, it waits up to 20 s before it polls again.
      return answer(mine.signal.aborted ? { control: { reconnect: true } } : {})
    } finally {
      if (held.get(computer) === mine) held.delete(computer)
    }
  }

  const acks = (computer: number, body: unknown): Answer => {
    const sent = Acks.safeParse(body)
    if (!sent.success) {
      return INVALID
    }
    if (sent.data.acks.length > MAX_ACKS) {
      return TOO_LARGE
    }
    const read = sent.data.acks.flatMap((ack) => Ack.safeParse(ack).data ?? [])
    const applied = store.acks(computer, sent.data.helloRev, read, now())
    if (!applied) {
      return HELLO_REQUIRED
    }
    for (const ack of applied) {
      const outcome = ack.step === 'done' ? ack.result.outcome : undefined
      log('ack', { computer, deliveryId: ack.deliveryId, step: ack.step, outcome })
    }
    return NO_CONTENT
  }

  const events = (computer: number, body: unknown): Answer => {
    const sent = Events.safeParse(body)
    if (!sent.success) {
      return INVALID
    }
    if (sent.data.events.length > MAX_EVENTS) {
      return TOO_LARGE
    }
    const { helloRev, seq } = sent.data
    const read = readEvents(sent.data.events)
    if (!store.events(computer, helloRev, seq, read.events, now())) {
      return HELLO_REQUIRED
    }
    const kinds = [...new Set(read.events.map((event) => event.kind))].join(',')
    log('events', { computer, seq, count: read.events.length, kinds, dropped: read.dropped })
    return NO_CONTENT
  }

  const replies = (computer: number, body: unknown): Answer => {
    const reply = ConnectorReplyRequestSchema.safeParse(body)
    if (!reply.success) {
      return INVALID
    }
    if (Buffer.byteLength(reply.data.text) > MAX_REPLY_BYTES) {
      return TOO_LARGE
    }
    const id = store.postReply(computer, reply.data, now())
    log('reply', { computer, saved: id ?? undefined })
    return id === null
      ? refusal(409, 'not_this_hosts_thread')
      : { status: 200, body: { status: 'posted', messageId: String(id) } }
  }

  const actions = async (computer: number, body: unknown): Promise<Answer> => {
    const asked = Action.safeParse(body)
    if (!asked.success) {
      return INVALID
    }
    const { botId, verb } = asked.data
    const bot = store.botOf(computer, botId)
    if (!bot) {
      return UNKNOWN_BOT
    }
    const slack = bot.connected ? slackBot?.(botId) : undefined
    const request = ConnectorActionRequestSchema.safeParse(body)
    const refused = (refusal: string, message: string) => ({ ok: false as const, refusal, message })
    const answer = !request.success
      ? refused('unsupported', "This connector server can't do that in Slack. Nothing was done.")
      : slack
        ? await act(slack, request.data)
        : verb === 'capabilities'
          ? { ok: true as const, result: { sources: [] } }
          : verb === 'places'
            ? { ok: true as const, result: { workspaces: [] } }
            : refused('not_connected', "This bot isn't connected to Slack on the connector server. Nothing was done.")
    log('action', { computer, bot: botId, verb: request.data?.verb, refused: answer.ok ? undefined : answer.refusal })
    return { status: 200, body: answer }
  }

  const members = async (bot: Bot, query: URLSearchParams): Promise<Answer> => {
    const team = query.get('team')
    const slack = slackBot?.(bot.id)
    if (!slack || (team && team !== slackIdsOf(bot).teamId)) {
      return { status: 200, body: { members: [], complete: true } }
    }
    return { status: 200, body: await findMembers(slack, query.get('q') ?? '') }
  }

  const slackState = (bot: Bot): object => ({
    state: 'installed',
    ...slackIdsOf(bot),
    installerUserId: bot.owner,
    // Orca polls only for a bot it has a Slack app on record for, and it writes that record when the
    // owner presses the button this flag puts in Connect Slack.
    ...(bot.connected ? {} : { updateNeeded: true })
  })

  const botRoute = (
    computer: number,
    bot: Bot,
    route: string,
    query: URLSearchParams,
    body: unknown
  ): Answer | Promise<Answer> => {
    const team = query.get('team')
    switch (route) {
      case 'GET slack':
        return {
          status: 200,
          body: team && team !== slackIdsOf(bot).teamId ? { state: 'not_created' } : slackState(bot)
        }
      case 'DELETE slack':
        if (!team || team === slackIdsOf(bot).teamId) {
          store.setConnected(computer, bot.id, false)
          log('disconnected', { computer, bot: bot.id })
        }
        return NO_CONTENT
      case 'POST slack/apps': {
        const asked = ConnectorBotSlackAppRequestSchema.safeParse(body)
        if (!asked.success) {
          return INVALID
        }
        if (asked.data.teamId !== slackIdsOf(bot).teamId) {
          return refusal(409, 'wrong_workspace')
        }
        store.setConnected(computer, bot.id, true)
        connect?.connected(computer, bot.id)
        log('connected', { computer, bot: bot.id })
        return {
          status: 200,
          body: { appId: slackIdsOf(bot).appId, authorizeUrl: `${publicUrl()}/connected` }
        }
      }
      case 'GET slack/members':
        return members(bot, query)
      default:
        return NO_SUCH_ROUTE
    }
  }

  const answerTo = async (request: IncomingMessage, response: ServerResponse): Promise<Answer> => {
    const token = /^Bearer (\S+)$/.exec(request.headers.authorization ?? '')?.[1]
    const credential = token ? store.credential(token) : null
    if (!token || !credential) {
      return INVALID_TOKEN
    }
    const { computer, epoch } = credential
    const url = new URL(request.url ?? '/', 'http://connector')
    const route = `${request.method} ${url.pathname}`
    const [, botPart, rest = ''] = /^\/v1\/connector\/bots\/([^/]+)\/(.+)$/.exec(url.pathname) ?? []
    const botId = botPart === undefined ? undefined : decoded(botPart)
    const bot = botId === undefined ? undefined : store.botOf(computer, botId)
    // One that no computer has yet can still be connected.
    if (bot === null && (!connect || store.bot(botId!))) {
      return UNKNOWN_BOT
    }
    const avatar = request.method === 'PUT' && rest === 'avatar'
    if (avatar && !bot) {
      return UNKNOWN_BOT
    }
    const body = await readBody(request, avatar ? AVATAR_REQUEST_BYTES : CONNECTOR_LIMITS.maxRequestBytes)
    // A body can take minutes to arrive, and the token may have been revoked meanwhile.
    if (store.credential(token)?.epoch !== epoch) {
      return INVALID_TOKEN
    }
    if (body === OVERSIZED) {
      return TOO_LARGE
    }
    if (avatar && botId !== undefined) {
      const current = store.botOf(computer, botId)
      if (!current) {
        return UNKNOWN_BOT
      }
      const picture = readAvatar(body)
      if (!picture) {
        return INVALID
      }
      if (picture.kind === 'upload') {
        connect?.setAvatar(computer, current, picture)
      }
      return NO_CONTENT
    }
    const asked = `${request.method} ${botId === undefined ? url.pathname : rest}`
    // Orca has words of its own for a bot this server doesn't know, and they don't help here.
    if (asked === 'POST slack/apps' && !bot?.agent) {
      const refused = [...inUse].find(([key, { bots }]) => key.startsWith(`${computer} ${epoch} `) && bots.has(botId!))
      if (refused) {
        return refused[1].answer
      }
    }
    const connecting = await connect?.answer(computer, epoch, botId, asked, url.searchParams, body)
    if (connecting) {
      return connecting
    }
    if (bot === null) {
      return UNKNOWN_BOT
    }
    if (bot) {
      return botRoute(computer, bot, `${request.method} ${rest}`, url.searchParams, body)
    }
    switch (route) {
      case 'PUT /v1/connector/hello':
        return hello(computer, epoch, body)
      case 'POST /v1/connector/poll':
        return poll(computer, body, response)
      case 'POST /v1/connector/acks':
        return acks(computer, body)
      case 'POST /v1/connector/events':
        return events(computer, body)
      case 'POST /v1/connector/replies':
        return replies(computer, body)
      case 'POST /v1/connector/actions':
        return actions(computer, body)
      // Orca asks every five minutes.
      case 'GET /v1/connector/access-requests':
        return { status: 200, body: { requests: [] } }
      default:
        return NO_SUCH_ROUTE
    }
  }

  const server = createServer(async (request, response) => {
    const url = URL.parse(request.url ?? '/', 'http://connector')
    if (url && (url.pathname === COMPUTERS_PATH || url.pathname === GITHUB_CALLBACK)) {
      if (computersPage) {
        const deleted = await computersPage.answer(request, response, url)
        if (deleted) {
          for (const key of inUse.keys()) {
            if (key.startsWith(`${deleted.id} `)) inUse.delete(key)
          }
          await connect?.unlist(deleted.id, deleted.botIds)
        }
      } else {
        response.writeHead(404).end()
      }
      return
    }
    if (request.method === 'GET' && request.url === '/connected') {
      response.setHeader('content-type', 'text/html; charset=utf-8')
      response.end(CONNECTED_PAGE)
      return
    }
    if (connect && request.method === 'GET' && request.url?.startsWith(`${CALLBACK_PATH}?`)) {
      const { status, html } = await connect.finish(request.url.slice(CALLBACK_PATH.length))
      response.writeHead(status, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
        'cache-control': 'no-store',
        // Its own address holds what Slack sent with the person.
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
        // What else such a request may bring along isn't read.
        connection: 'close'
      })
      response.end(html)
      return
    }
    let answer: Answer
    try {
      answer = await answerTo(request, response)
    } catch (error) {
      if (error instanceof SlackError) {
        log('slack-error', error.facts)
        answer = slackFailure(error)
      } else {
        // Only what an error is and where: its message may quote what someone wrote.
        const { name, code, stack } = error as NodeJS.ErrnoException
        const at = stack?.split('\n').find((line) => line.startsWith('    at '))?.trim()
        log('error', { name, code, at })
        answer = refusal(500, 'internal_error')
      }
    }
    response.statusCode = answer.status
    if (stopping) {
      response.setHeader('connection', 'close')
    }
    if (answer.body === undefined) {
      response.end()
      return
    }
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify(answer.body))
  })
  // Longer than a proxy keeps its side open, so a request never lands on a socket just closed here.
  server.keepAliveTimeout = 75_000

  return {
    server,
    stop: () =>
      new Promise((resolve) => {
        stopping = true
        connect?.stop()
        server.close(() => resolve())
        server.closeIdleConnections()
        setTimeout(() => server.closeAllConnections(), STOP_GRACE_MS).unref()
      })
  }
}

/** Undefined for one that hasn't said its name to this version yet. */
const nameOf = (host: string): string | undefined => (host ? (JSON.parse(host) as string[])[0] : undefined)

/** Orca shows these words in Settings and in Connect Slack, and drops them past 500 characters. A 401 would
 *  get Orca's own words instead. */
function tokenInUse({ computer, host, sameName }: { computer: string; host: string; sameName: boolean }): Answer {
  const name = nameOf(host)?.slice(0, 40)
  const message =
    `Another computer${name ? `, “${name}”,` : ''} already uses this token, so this one is not connected. ` +
    'Each computer needs its own token: ask whoever runs the connector server for one. ' +
    (sameName ? 'If this is the same computer, wait 3 minutes. ' : '') +
    'If this computer replaces the other one, they can run “token revoke” and “token issue” for ' +
    `“${computer.slice(0, 40)}”: the new token works here, and the other computer is disconnected.`
  return { status: 409, body: { error: 'token_in_use', message } }
}

/** Orca asks again after a 5xx; the rest it shows its owner. */
function slackFailure({ code, needed, unsure, retryMs }: SlackError): Answer {
  if (retryMs) {
    return refusal(429, 'rate_limited')
  }
  return unsure
    ? refusal(503, 'slack_unavailable')
    : { status: 409, body: { error: 'slack_refused', message: `Slack refused it: ${code}${needed ? `, needs ${needed}` : ''}` } }
}

/** The bot's Slack app, or made-up ids for one that only the test commands talk to. */
function slackIdsOf({ id, slack }: Bot) {
  return slack
    ? {
        teamId: slack.teamId,
        teamName: slack.teamName,
        appId: slack.appId,
        botUserId: slack.botUserId
      }
    : {
        teamId: TEST_TEAM_ID,
        teamName: 'Test workspace (no Slack app)',
        appId: testAppId(id),
        botUserId: testBotUserId(id)
      }
}

function decoded(part: string): string {
  try {
    return decodeURIComponent(part)
  } catch {
    return ''
  }
}

const OVERSIZED = Symbol('oversized')

/** The request's JSON; undefined for none or unreadable, which every schema refuses. */
async function readBody(request: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length
    // The rest is still read, so the answer reaches a client that is still sending.
    if (size <= limit) {
      chunks.push(chunk)
    }
  }
  if (size > limit) {
    return OVERSIZED
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return undefined
  }
}
