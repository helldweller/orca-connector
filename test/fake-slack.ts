// Slack as a bot sees it: the Web API methods this server calls, and Socket Mode.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { WebSocketServer, type WebSocket } from 'ws'

export const TEAM = 'T0HOME'
export const APP = 'A0BOT'
export const BOT = 'U0BOT'
export const CHANNEL = 'C0ROOM'

export type Message = { channel: string; ts: string; user: string; text: string; thread_ts?: string; [more: string]: unknown }
type Failure = {
  status?: number
  error?: string
  needed?: string
  errors?: unknown
  response_metadata?: object
  retryAfter?: number
  after?: boolean
  hang?: boolean
}

const member = (id: string, more: object = {}) => ({
  id,
  team_id: TEAM,
  name: id.toLowerCase(),
  profile: { display_name: `Name of ${id}` },
  deleted: false,
  is_bot: false,
  is_restricted: false,
  is_ultra_restricted: false,
  ...more
})

export class FakeSlack {
  url = ''
  readonly users = new Map(
    [
      member('U0OWNER'),
      member('U0MEMBER'),
      member('U0STRANGER'),
      member('U0GUEST', { is_restricted: true }),
      member('U0GONE', { deleted: true }),
      member('U0FOREIGN', { team_id: 'T0OTHER' })
    ].map((user) => [user.id, user])
  )
  members = [...this.users.keys()]
  /** The most people in one page of users.list. */
  peoplePage = 1_000
  /** What conversations.info says of a channel beside the usual. */
  readonly channels = new Map<string, object>()
  /** Channels the bot was put out of. */
  readonly left = new Set<string>()
  /** The most messages in one answer. */
  pageSize = 1_000
  /** Whether a page of a channel has the message it should end before, once more. */
  repeatsEdge = false
  /** The clock of Slack; null when its answers don't tell the time. */
  now: () => number | null = Date.now
  messages: Message[] = []
  readonly ephemeral: { channel: string; user: string; text: string; thread_ts?: string }[] = []
  readonly reactions = new Map<string, string[]>()
  readonly calls: { method: string; args: Record<string, string>; token: string; file?: Buffer }[] = []
  /** Answers to give before the real one, by method; `after` does the work first and loses the answer. */
  readonly failures = new Map<string, Failure[]>()
  private readonly during = new Map<string, () => unknown>()
  readonly sockets = new Set<WebSocket>()
  readonly acked = new Set<string>()
  socketApp = APP
  /** The app whose bot it is. */
  app = APP
  /** Apps made from a manifest, oldest first. */
  readonly made: { id: string; clientId: string; secret: string; manifest: any }[] = []
  readonly icons = new Map<string, Buffer>()
  /** Configuration refresh tokens it takes, each once, and whose they are: `user` or `user@workspace`. */
  readonly refreshTokens = new Map([['xoxe-1-secret-refresh', 'U0OWNER']])
  private readonly configTokens = new Map<string, string>()
  private readonly codes = new Map<string, { redirectUri: string; given: object }>()
  scopes =
    'app_mentions:read,chat:write,groups:history,groups:read,im:history,reactions:write,users:read'
  // Ahead of the bot's first connection, so that what is written in a test is written after it.
  private clock = Math.floor(Date.now() / 1000) + 10
  private envelopes = 0
  private readonly http = createServer((request, response) => void this.answer(request, response))
  private readonly wss = new WebSocketServer({ server: this.http })

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.http.listen(0, '127.0.0.1', resolve))
    this.url = `http://127.0.0.1:${(this.http.address() as AddressInfo).port}/api/`
    this.wss.on('connection', (socket) => {
      this.sockets.add(socket)
      socket.on('close', () => this.sockets.delete(socket))
      socket.on('message', (data) => this.acked.add(JSON.parse(String(data)).envelope_id))
      socket.send(JSON.stringify({ type: 'hello', connection_info: { app_id: this.socketApp } }))
    })
    return this
  }

  stop(): void {
    this.sockets.forEach((socket) => socket.terminate())
    this.http.closeAllConnections()
    this.http.close()
  }

  nextTs(): string {
    return `${this.clock++}.000100`
  }

  /** By the wall clock, as Slack's are. */
  private wallTs(): string {
    return `${(Date.now() / 1000).toFixed(3)}${String(this.clock++ % 1000).padStart(3, '0')}`
  }

  failNext(method: string, ...failures: Failure[]): void {
    this.failures.set(method, [...(this.failures.get(method) ?? []), ...failures])
  }

  /** Something that happens while the next call of a method is on its way. */
  meanwhile(method: string, happens: () => unknown): void {
    this.during.set(method, happens)
  }

  /** Someone approves an install link: the address Slack sends them back to. `more` changes what it gives. */
  approve(link: string, user = 'U0OWNER', more: object = {}): string {
    const asked = new URL(link).searchParams
    const app = this.made.find(({ clientId }) => clientId === asked.get('client_id'))
    const redirectUri = asked.get('redirect_uri')!
    if (!app?.manifest.oauth_config.redirect_urls.includes(redirectUri)) {
      throw new Error('bad_redirect_uri')
    }
    const code = `secret-code-${this.codes.size}`
    const given = {
      ok: true,
      access_token: 'xoxb-secret-bot',
      token_type: 'bot',
      app_id: app.id,
      team: { id: TEAM, name: 'Home' },
      enterprise: null,
      is_enterprise_install: false,
      authed_user: { id: user },
      ...more
    }
    this.codes.set(code, { redirectUri, given })
    return `${redirectUri}?${new URLSearchParams({ code, state: asked.get('state')! }).toString()}`
  }

  /** What the bot has posted, in order. */
  posts(thread?: string): string[] {
    return this.messages
      .filter(({ user, thread_ts }) => user === BOT && (!thread || thread_ts === thread))
      .map(({ text }) => text)
  }

  reactionsOn({ channel, ts }: Message): string[] {
    return this.reactions.get(`${channel}:${ts}`) ?? []
  }

  callsTo(method: string) {
    return this.calls.filter((call) => call.method === method)
  }

  /** Someone writes a message; the event Slack makes of it is not sent yet. */
  write(user: string, text: string, more: Partial<Message> = {}): Message {
    const message = { channel: CHANNEL, ts: this.nextTs(), user, text, ...more }
    this.messages.push(message)
    return message
  }

  event(message: object, type = 'message', outer: object = {}) {
    return {
      type: 'event_callback',
      api_app_id: this.app,
      team_id: TEAM,
      authorizations: [{ team_id: TEAM, user_id: BOT, is_bot: true }],
      event: { type, team: TEAM, ...message },
      ...outer
    }
  }

  /** Sends an event the way Slack does: to one connection, again while it isn't acknowledged. */
  async deliver(payload: object, type = 'events_api', tries = 40): Promise<void> {
    const envelope_id = `e${this.envelopes++}`
    for (let left = tries; left > 0; left--) {
      const socket = [...this.sockets].at(-1)
      socket?.send(JSON.stringify({ type, envelope_id, payload }))
      for (let wait = 0; wait < 10; wait++) {
        await sleep(5)
        if (this.acked.has(envelope_id)) {
          return
        }
      }
    }
    throw new Error('never acknowledged')
  }

  /** Someone writes in a channel, and the bot hears of it. */
  async say(user: string, text: string, more: Partial<Message> = {}): Promise<Message> {
    const message = this.write(user, text, more)
    await this.deliver(this.event({ channel_type: 'group', ...message }))
    return message
  }

  /** What a message of the bot's says, block by block, as one text. */
  read(message: Message): string {
    const texts: string[] = []
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) {
        node.forEach(walk)
      } else if (typeof node === 'object' && node !== null) {
        const { type, text, user_id: user } = node as Record<string, unknown>
        if (type !== 'button') {
          texts.push(typeof text === 'string' ? text : user ? `<@${String(user)}>` : '')
          Object.values(node).forEach(walk)
        }
      }
    }
    walk((message.blocks as object[]).filter((block) => (block as { type: string }).type !== 'context'))
    return texts.join('')
  }

  buttons(message: Message | undefined): { action_id: string; value: string; text: { text: string } }[] {
    const blocks = (message?.blocks ?? []) as { type: string; elements: never[] }[]
    return blocks.filter(({ type }) => type === 'actions').flatMap(({ elements }) => elements)
  }

  /** The event Slack makes of a press of a button that says `label`. */
  press(message: Message, label: string, user = 'U0OWNER', more: object = {}) {
    const button = this.buttons(message).find(({ text }) => text.text === label)
    if (!button) {
      throw new Error(`no button ${label}`)
    }
    return {
      type: 'block_actions',
      api_app_id: this.app,
      team: { id: TEAM },
      user: { id: user, team_id: TEAM },
      container: {
        type: 'message',
        channel_id: message.channel,
        message_ts: message.ts,
        thread_ts: message.thread_ts,
        is_ephemeral: false
      },
      actions: [{ type: 'button', action_id: button.action_id, value: button.value, action_ts: this.wallTs() }],
      ...more
    }
  }

  /** Someone presses a button, and the bot hears of it. */
  async click(message: Message, label: string, user = 'U0OWNER'): Promise<void> {
    await this.deliver(this.press(message, label, user), 'interactive')
  }

  private async answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = []
    for await (const chunk of request as AsyncIterable<Buffer>) {
      chunks.push(chunk)
    }
    const body = Buffer.concat(chunks)
    const method = request.url!.replace('/api/', '')
    const contentType = request.headers['content-type'] ?? ''
    let args: Record<string, string>
    let file: Buffer | undefined
    if (contentType.startsWith('multipart/form-data')) {
      const form = await new Response(body, { headers: { 'content-type': contentType } }).formData()
      args = Object.fromEntries([...form].filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
      const uploaded = form.get('file')
      if (uploaded instanceof File && uploaded.type === 'image/png') {
        file = Buffer.from(await uploaded.arrayBuffer())
      }
    } else {
      args = Object.fromEntries(new URLSearchParams(body.toString()))
    }
    const authorization = request.headers.authorization ?? ''
    this.calls.push({ method, args, token: authorization.replace(/^Bearer /, ''), ...(file && { file }) })
    const happens = this.during.get(method)
    this.during.delete(method)
    await happens?.()
    const failure = this.failures.get(method)?.shift()
    if (failure?.after) {
      this.handle(method, args, authorization, file)
    }
    if (failure?.hang) {
      request.socket.destroy()
      return
    }
    const answer = failure
      ? { ok: false, error: failure.error, needed: failure.needed, errors: failure.errors, response_metadata: failure.response_metadata }
      : this.handle(method, args, authorization, file)
    response.statusCode = failure?.status ?? 200
    if (failure?.retryAfter) {
      response.setHeader('retry-after', String(failure.retryAfter))
    }
    response.setHeader('x-oauth-scopes', this.scopes)
    const now = this.now()
    response.sendDate = false
    if (now !== null) {
      response.setHeader('date', new Date(now).toUTCString())
    }
    response.end(JSON.stringify(answer))
  }

  private isPublic(channel: string): boolean {
    return (this.channels.get(channel) as { is_private?: boolean } | undefined)?.is_private === false
  }

  private handle(method: string, args: Record<string, string>, authorization: string, file?: Buffer): object {
    const { channel = '', ts = '', user = '', name = '', timestamp = '' } = args
    const no = (error: string) => ({ ok: false, error })
    switch (method) {
      case 'tooling.tokens.rotate': {
        const whose = this.refreshTokens.get(args.refresh_token!)
        if (!whose || authorization) {
          return no('invalid_refresh_token')
        }
        this.refreshTokens.delete(args.refresh_token!)
        const token = `xoxe.xoxp-secret-config-${this.configTokens.size}`
        this.configTokens.set(`Bearer ${token}`, whose)
        const [user_id, team_id = TEAM] = whose.split('@')
        return { ok: true, token, refresh_token: 'xoxe-1-secret-next', team_id, user_id }
      }
      case 'apps.manifest.create': {
        if (!this.configTokens.has(authorization)) {
          return no('invalid_auth')
        }
        const manifest = JSON.parse(args.manifest!)
        if (!/[a-z0-9]/i.test(manifest.features.bot_user.display_name.slice(0, 21))) {
          return {
            ...no('invalid_manifest'),
            errors: [{ message: 'Invalid app bot name', pointer: '/features/bot_user/display_name' }]
          }
        }
        const id = this.made.length ? `${APP}${this.made.length}` : APP
        const app = { id, clientId: `1.${id}`, secret: `secret-client-${id}`, manifest }
        this.made.push(app)
        const credentials = { client_id: app.clientId, client_secret: app.secret, signing_secret: 'secret-signing' }
        return { ok: true, app_id: id, credentials, ...(args.generate_app_token === 'true' ? { app_token: 'xapp-secret-app' } : {}) }
      }
      case 'apps.manifest.export': {
        const app = this.made.find(({ id }) => id === args.app_id)
        return app && this.configTokens.has(authorization)
          ? { ok: true, manifest: { ...app.manifest, _metadata: { major_version: 2, minor_version: 1 } } }
          : no(app ? 'invalid_auth' : 'app_not_found')
      }
      case 'apps.manifest.update': {
        const app = this.made.find(({ id }) => id === args.app_id)
        if (!app || !this.configTokens.has(authorization)) {
          return no(app ? 'invalid_auth' : 'app_not_found')
        }
        app.manifest = JSON.parse(args.manifest!)
        return { ok: true, app_id: app.id, permissions_updated: false }
      }
      case 'apps.icon.set': {
        const appId = args.app_id ?? ''
        if (!this.configTokens.has(authorization)) return no('invalid_auth')
        if (!this.made.some(({ id }) => id === appId)) return no('invalid_app')
        if (args.url) return no(file ? 'invalid_parameters' : 'icon_not_accessible')
        if (!file) return no('missing_arguments')
        if (file.length < 24 || file.toString('hex', 0, 8) !== '89504e470d0a1a0a') return no('error_bad_format')
        if ([file.readUInt32BE(16), file.readUInt32BE(20)].some((size) => size < 512 || size > 2000)) {
          return no('invalid_icon_size')
        }
        this.icons.set(appId, file)
        return { ok: true }
      }
      case 'oauth.v2.access': {
        const { redirectUri, given } = this.codes.get(args.code!) ?? {}
        const app = this.made.find(
          ({ clientId, secret }) => authorization === `Basic ${Buffer.from(`${clientId}:${secret}`).toString('base64')}`
        )
        this.codes.delete(args.code!)
        if (!given || !app) {
          return no(app ? 'invalid_code' : 'bad_client_secret')
        }
        if (redirectUri !== args.redirect_uri) {
          return no('bad_redirect_uri')
        }
        this.app = this.socketApp = app.id
        return given
      }
      case 'auth.test':
        return { ok: true, team: 'Home', team_id: TEAM, user_id: BOT, bot_id: 'B0BOT' }
      case 'bots.info':
        return { ok: true, bot: { id: 'B0BOT', app_id: this.app, user_id: BOT } }
      case 'apps.connections.open':
        return { ok: true, url: this.url.replace('http', 'ws') }
      case 'users.info':
        return this.users.has(user) ? { ok: true, user: this.users.get(user) } : no('user_not_found')
      case 'users.list': {
        const all = [...this.users.values()]
        const end = Number(args.cursor || 0) + Math.min(Number(args.limit), this.peoplePage)
        const page = all.slice(Number(args.cursor || 0), end)
        return { ok: true, members: page, response_metadata: { next_cursor: end < all.length ? String(end) : '' } }
      }
      case 'conversations.info': {
        if (channel.startsWith('D')) {
          return { ...no('missing_scope'), needed: 'im:read' }
        }
        const info = { id: channel, is_member: !this.left.has(channel), is_private: true, ...this.channels.get(channel) }
        const needed = info.is_private ? 'groups:read' : 'channels:read'
        return this.scopes.includes(needed)
          ? { ok: true, channel: info }
          : { ...no('missing_scope'), needed, provided: this.scopes }
      }
      case 'conversations.members':
        return { ok: true, members: this.members }
      case 'conversations.replies':
      case 'conversations.history': {
        const { oldest = '0', latest = '9', cursor = '0', limit = '100' } = args
        const thread = method === 'conversations.replies' ? ts : undefined
        const needed = channel.startsWith('D') ? 'im:history' : this.isPublic(channel) ? 'channels:history' : 'groups:history'
        if (!this.scopes.includes(needed)) {
          return { ...no('missing_scope'), needed }
        }
        if (this.left.has(channel)) {
          return no(thread ? 'channel_not_found' : 'not_in_channel')
        }
        const here = this.messages
          .filter((each) => each.channel === channel)
          .sort((one, other) => (one.ts < other.ts ? -1 : 1))
        const isEdge = (each: Message) => args.inclusive === 'true' && (each.ts === oldest || each.ts === latest)
        const found = here.filter((each) =>
          isEdge(each) && (thread ? each.thread_ts === thread : !each.thread_ts) ? true : thread
            ? each.ts === thread || (each.thread_ts === thread && each.ts > oldest && each.ts < latest)
            : (!each.thread_ts || each.subtype === 'thread_broadcast') &&
              each.ts > oldest &&
              (each.ts < latest || (this.repeatsEdge && each.ts === latest))
        )
        if (!thread) {
          found.reverse()
        }
        const end = Number(cursor) + Math.min(Number(limit), this.pageSize)
        // With `oldest`, a cursor of the real one leaves out the first reply of each later page.
        const start = Number(cursor) + Number(thread !== undefined && cursor !== '0' && oldest !== '0')
        const messages = found.slice(start, end).map(({ metadata, channel_type: _, ...message }) => {
          const replies = here.filter((each) => each.thread_ts === message.ts)
          return {
            team: TEAM,
            ...message,
            ...(args.include_all_metadata === 'true' && metadata ? { metadata } : {}),
            ...(replies.length
              ? { thread_ts: message.ts, reply_count: replies.length, latest_reply: replies.at(-1)!.ts }
              : {})
          }
        })
        const next_cursor = end < found.length ? String(end) : ''
        return { ok: true, messages, has_more: next_cursor !== '', response_metadata: { next_cursor } }
      }
      case 'users.conversations': {
        const scopeOf = { public_channel: 'channels:read', private_channel: 'groups:read', im: 'im:read' }
        const types = args.types!.split(',') as (keyof typeof scopeOf)[]
        const needed = types.map((type) => scopeOf[type]).find((scope) => !this.scopes.includes(scope))
        if (needed) {
          return { ...no('missing_scope'), needed }
        }
        const ids = new Set([CHANNEL, ...this.channels.keys(), ...this.messages.map((each) => each.channel)])
        const channels = [...ids]
          .filter((id) => !this.left.has(id))
          .map((id) =>
            id.startsWith('D')
              ? { id, is_im: true, type: 'im' }
              : {
                  id,
                  is_private: true,
                  type: this.isPublic(id) ? 'public_channel' : 'private_channel',
                  ...this.channels.get(id)
                }
          )
          .filter(({ type }) => types.includes(type as never))
        return { ok: true, channels }
      }
      case 'chat.postMessage': {
        const posted = this.write(BOT, args.markdown_text ?? args.text ?? '', {
          channel,
          ts: this.wallTs(),
          bot_id: 'B0BOT',
          ...(args.blocks ? { blocks: JSON.parse(args.blocks) } : {}),
          ...(args.metadata ? { metadata: JSON.parse(args.metadata) } : {}),
          ...(args.thread_ts ? { thread_ts: args.thread_ts } : {})
        })
        return { ok: true, channel, ts: posted.ts }
      }
      case 'chat.update': {
        const message = this.messages.find((each) => each.channel === channel && each.ts === ts)
        if (!message) {
          return no('message_not_found')
        }
        Object.assign(message, { text: args.markdown_text ?? args.text, blocks: args.blocks ? JSON.parse(args.blocks) : undefined })
        return { ok: true, channel, ts }
      }
      case 'chat.postEphemeral':
        this.ephemeral.push({ channel, user, text: args.text!, thread_ts: args.thread_ts! })
        return { ok: true }
      case 'chat.delete': {
        const before = this.messages.length
        this.messages = this.messages.filter((each) => each.ts !== ts)
        return before === this.messages.length ? no('message_not_found') : { ok: true }
      }
      case 'reactions.add':
      case 'reactions.remove': {
        const key = `${channel}:${timestamp}`
        const now = this.reactions.get(key) ?? []
        const add = method === 'reactions.add'
        if (now.includes(name) === add) {
          return no(add ? 'already_reacted' : 'no_reaction')
        }
        this.reactions.set(key, add ? [...now, name] : now.filter((each) => each !== name))
        return { ok: true }
      }
      default:
        return no('unknown_method')
    }
  }
}
