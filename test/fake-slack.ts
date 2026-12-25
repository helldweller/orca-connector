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
type Failure = { status?: number; error?: string; needed?: string; retryAfter?: number; after?: boolean; hang?: boolean }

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
  /** What conversations.info says of a channel beside the usual. */
  readonly channels = new Map<string, object>()
  messages: Message[] = []
  readonly ephemeral: { channel: string; user: string; text: string; thread_ts?: string }[] = []
  readonly reactions = new Map<string, string[]>()
  readonly calls: { method: string; args: Record<string, string>; token: string }[] = []
  /** Answers to give before the real one, by method; `after` does the work first and loses the answer. */
  readonly failures = new Map<string, Failure[]>()
  private readonly during = new Map<string, () => unknown>()
  readonly sockets = new Set<WebSocket>()
  readonly acked = new Set<string>()
  socketApp = APP
  scopes =
    'app_mentions:read,chat:write,groups:history,groups:read,im:history,reactions:write,users:read'
  private clock = 1_800_000_000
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
      api_app_id: APP,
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
      api_app_id: APP,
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
    let body = ''
    for await (const chunk of request) {
      body += chunk
    }
    const method = request.url!.replace('/api/', '')
    const args = Object.fromEntries(new URLSearchParams(body))
    this.calls.push({ method, args, token: request.headers.authorization?.slice(7) ?? '' })
    const happens = this.during.get(method)
    this.during.delete(method)
    await happens?.()
    const failure = this.failures.get(method)?.shift()
    if (failure?.after) {
      this.handle(method, args)
    }
    if (failure?.hang) {
      request.socket.destroy()
      return
    }
    const answer = failure ? { ok: false, error: failure.error, needed: failure.needed } : this.handle(method, args)
    response.statusCode = failure?.status ?? 200
    if (failure?.retryAfter) {
      response.setHeader('retry-after', String(failure.retryAfter))
    }
    response.setHeader('x-oauth-scopes', this.scopes)
    response.end(JSON.stringify(answer))
  }

  private handle(method: string, args: Record<string, string>): object {
    const { channel = '', ts = '', user = '', name = '', timestamp = '' } = args
    const no = (error: string) => ({ ok: false, error })
    switch (method) {
      case 'auth.test':
        return { ok: true, team: 'Home', team_id: TEAM, user_id: BOT, bot_id: 'B0BOT' }
      case 'bots.info':
        return { ok: true, bot: { id: 'B0BOT', app_id: APP, user_id: BOT } }
      case 'apps.connections.open':
        return { ok: true, url: this.url.replace('http', 'ws') }
      case 'users.info':
        return this.users.has(user) ? { ok: true, user: this.users.get(user) } : no('user_not_found')
      case 'conversations.info': {
        const info = { id: channel, is_member: true, is_private: true, ...this.channels.get(channel) }
        const needed = info.is_private ? 'groups:read' : 'channels:read'
        return this.scopes.includes(needed)
          ? { ok: true, channel: info }
          : { ...no('missing_scope'), needed, provided: this.scopes }
      }
      case 'conversations.members':
        return { ok: true, members: this.members }
      case 'conversations.replies':
      case 'conversations.history': {
        const { oldest = '0', latest = '9' } = args
        const thread = method === 'conversations.replies' ? ts : undefined
        const messages = this.messages.filter(
          (each) =>
            each.channel === channel &&
            (thread ? each.ts === thread || each.thread_ts === thread : !each.thread_ts) &&
            each.ts > oldest &&
            each.ts < latest
        )
        if (args.include_all_metadata !== 'true') {
          return { ok: true, messages: messages.map(({ metadata: _, ...message }) => message) }
        }
        return { ok: true, messages }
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
        Object.assign(message, { text: args.text, blocks: JSON.parse(args.blocks!) })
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
