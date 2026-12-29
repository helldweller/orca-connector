// One bot in Slack. What Slack sends is kept in the database before it is acknowledged, and what the bot
// says is read from there, so either side of this can stop at any point and pick up where it was.
import { setTimeout as sleep } from 'node:timers/promises'
import { ZodError } from 'zod'
import type { ConnectorActionResult } from '../contract/action-messages.js'
import { BARE_MENTION_TEXT, type ConnectorContextItem } from '../contract/delivery-messages.js'
import type { Prompt } from '../host/events.js'
import type { Log } from '../host/server.js'
import {
  conversationId,
  SlackStore,
  type InboxMessage,
  type PromptRow,
  type Thread,
  type WaitingPress,
  type WaitingReply
} from '../store/slack-store.js'
import { othersOf, Refused, type RefusalCode, type SlackApp, type Store } from '../store/store.js'
import { slackApi, SlackError, type SlackAnswer, type SlackCall } from './api.js'
import { buttonsOf, buttonValue, looksOf, promptCard, statusCard, takesWords, type Card, type PromptState } from './cards.js'
import { asEvent, hears, plainText, readSlackEvent, readSlackPress, timeOf } from './events.js'
import { runSocket } from './socket.js'
import { replyText, splitPosts, withFewMentions, withoutBroadcasts } from './text.js'

export const SLACK_API = 'https://slack.com/api/'
export type SlackTokens = { bot: string; app: string }

const TOO_MUCH = '_The bot wrote more than it may post here. The rest is in Orca._'
const NOTES: Record<RefusalCode, string> = {
  not_allowed: "You can't ask this bot. Its owner decides who can.",
  not_connected: "This bot isn't connected in Orca yet.",
  not_listed: "This bot isn't available in Orca right now.",
  bad_length: 'That message is too long for this bot.',
  too_many: 'You have sent this bot many messages in a short time. Try again in a few minutes.',
  owner_only: "Only this bot's owner can answer or stop it.",
  closed: 'That question is closed.',
  not_running: 'Nothing is running here that this could stop.',
  already: 'That is under way already.',
  late: 'That press came through too late to act on. Press again if you still want it.',
  other: "This bot couldn't take your message."
}
const NOTE_AGAIN_MS = 10 * 60_000
const PERSON_KNOWN_MS = 5 * 60_000
const RECHECK_MS = 60_000
const DIRECTORY_KNOWN_MS = 10 * 60_000
// How old what Slack said of a channel may be, for hearing in it and for reactions.
const PLACE_KNOWN_MS = 5_000
// A thread Slack fails to give for this long goes unread; a message that fails for an hour is dropped.
const UNREAD_AFTER_MS = 2 * 60_000
const DROPPED_AFTER_MS = 60 * 60_000
// From the press to the computer that acts on it. After that the one who pressed no longer expects it.
const PRESS_GOOD_MS = 5 * 60_000
// Slack takes such a card from no one; anything else it says against one may pass.
const BAD_CARD = new Set(['invalid_blocks', 'invalid_blocks_format', 'msg_blocks_too_long', 'msg_too_long'])
// There is no message left to change.
const NO_MESSAGE = new Set(['message_not_found', 'cant_update_message', 'channel_not_found'])
const MAX_HOLD_MS = 5 * 60_000
// A message older than this wakes no one; one that was missed is only counted.
const TOO_OLD_MS = 24 * 60 * 60_000
// Read again before what was heard last: Slack may send events in another order than they were written.
const OVERLAP_MS = 2 * 60_000
// Each of the bot's threads takes a call to read, so those quiet for longer aren't.
const THREAD_QUIET_MS = 7 * 24 * 60 * 60_000
// There is nothing to read any more, or not for this bot. Anything else Slack says may pass.
const GONE = new Set(['channel_not_found', 'thread_not_found', 'not_in_channel', 'is_archived', 'missing_scope'])
const JOINED = new Set(['channel_join', 'group_join'])
// By kind of conversation, as Slack names them: what finding and reading what was missed there takes.
const READING = {
  public_channel: ['channels:read', 'channels:history'],
  private_channel: ['groups:read', 'groups:history'],
  im: ['im:read', 'im:history']
}
// What the agent may post by itself in one turn, and all it may post in a thread in ten minutes. The
// answer to a request always fits: at 32 KB it is three or four posts, and requests have a limit too.
const MAX_POSTS_IN_TURN = 10
export const MAX_POSTS_LATELY = 40
export const LATELY_MS = 10 * 60_000
const POST_EVENT = 'orca_connector_post'
const MAX_CONTEXT = 20
const MAX_CONTEXT_CHARS = 4_000
const EMOJI: Record<string, string> = { eyes: 'eyes', done: 'white_check_mark' }

export type SlackBotOptions = {
  store: Store
  botId: string
  tokens: SlackTokens
  log: Log
  now?: () => number
  apiUrl?: string
  tickMs?: number
  /** Slack takes about one message a second in a channel. */
  paceMs?: number
  /** How long after a post whose answer was lost to look whether it landed. */
  landMs?: number
  /** Between two calls that read what was missed: Slack takes 50 a minute, and what comes live needs some. */
  readMs?: number
  backoffMs?: number
  silentForMs?: number
}

export type Person = { name: string | undefined; member: boolean; at: number }
/** A full member of the workspace, as a search shows them. */
export type Member = { id: string; name: string; names: string[]; avatarUrl?: string }

/** Where messages may have been missed: a channel, direct messages, or a thread in either. */
type Place = {
  key: string
  channel: string
  thread: string | null
  kind: InboxMessage['kind']
  /** The last message of the page before: where the next one starts. */
  from?: string | undefined
}

/** What to read after a connection. */
class Round {
  listed = false
  taken = 0
  readonly tooOld = new Set<string>()
  readonly todo = new Map<string, Place>()
  readonly done = new Set<string>()
  /** When the bot last came into a channel, where that is seen. */
  readonly joined = new Map<string, string>()

  /** `since`: when the connection was made, by Slack's clock. */
  constructor(readonly connected: boolean, readonly since?: number) {}

  add(channel: string, thread: string | null, kind: InboxMessage['kind']): void {
    const key = placeKey(channel, thread)
    if (!this.done.has(key) && !this.todo.has(key)) {
      this.todo.set(key, { key, channel, thread, kind })
    }
  }
}

const readMethod = (thread: string | null): string =>
  thread ? 'conversations.replies' : 'conversations.history'
const placeKey = (channel: string, thread: string | null): string => `read:${channel}:${thread ?? ''}`
/** A time as Slack writes it. */
const slackTime = (ms: number): string => (ms / 1000).toFixed(6)

/** Slack's plain no: making the call again would change nothing. */
const isRefusal = (error: unknown): error is SlackError =>
  error instanceof SlackError && !error.unsure && !error.badToken && !error.retryMs

const isGone = (error: unknown): error is SlackError => error instanceof SlackError && GONE.has(error.code)

export class SlackBot {
  readonly slack: SlackStore
  readonly call: SlackCall
  private readonly stopping = new AbortController()
  private readonly people = new Map<string, Person>()
  private readonly noted = new Map<string, number>()
  private readonly places = new Map<string, { open: boolean; name: string; at: number }>()
  /** Who is in the workspace, as far as it was read; `cursor`: where the rest starts. */
  private directory = { members: new Map<string, Member>(), cursor: '' as string | undefined, at: 0 }
  private reading: Promise<void> | undefined
  /** What failed and waits for its next try, so that nothing else waits with it. */
  private readonly held = new Map<string, { until: number; tries: number }>()
  readonly now: () => number
  /** Null once nothing is missed; until then the database's `readTo` stays where it is. */
  private round: Round | null = new Round(false)
  /** Conversations in which something new waits for what was missed, and since when. */
  private readonly waits = new Map<string, number>()
  /** Messages that came live: their authors were in the channel a moment ago. */
  private readonly live = new Set<string>()
  private lacking = ''
  /** Posts an agent waits for: Orca asks again for one that takes longer than it waits. */
  readonly posting = new Map<string, { request: string; result: Promise<ConnectorActionResult> }>()
  private running: Promise<unknown> = Promise.resolve()
  private socketAppId: string | undefined

  constructor(private readonly options: SlackBotOptions) {
    this.slack = new SlackStore(options.store)
    this.now = options.now ?? Date.now
    this.call = this.api(options.tokens.bot)
  }

  private api(token: string): SlackCall {
    const { log, botId: bot, apiUrl: url = SLACK_API } = this.options
    return slackApi(token, {
      url,
      signal: this.stopping.signal,
      onLimit: (method, ms) => log('slack-limited', { bot, method, ms })
    })
  }

  /** Read each time: the command line can change its limits while the server runs. */
  get app(): SlackApp | null {
    return this.options.store.bot(this.options.botId)?.slack ?? null
  }

  get id(): string {
    return this.options.botId
  }

  hasSlackConnection(appId: string): boolean {
    return this.socketAppId === appId
  }

  /** Who may ask the bot, as far as the lists go: of `others` only full members of the workspace may. */
  askers(): { owner: string; others: string[]; onlyOwner: boolean } {
    const bot = this.options.store.bot(this.id)
    return { owner: bot?.owner ?? '', others: bot ? othersOf(bot) : [], onlyOwner: bot?.slack?.onlyOwner === true }
  }

  start(): void {
    const { app } = this
    const { botId, tokens, log, backoffMs, silentForMs } = this.options
    if (!app || !tokens.bot || !tokens.app) {
      return
    }
    const open = this.api(tokens.app)
    let openedAt: number | undefined
    this.running = Promise.all([
      runSocket({
        open: async () => {
          const { url, slackNow } = await open('apps.connections.open')
          openedAt = slackNow
          return String(url)
        },
        appId: app.appId,
        keep: (payload) => this.keep(payload),
        connected: () => {
          this.round = new Round(true, openedAt)
        },
        connectionChanged: (alive) => {
          this.socketAppId = alive ? app.appId : undefined
        },
        log: (event, facts) => log(event, { bot: botId, ...facts }),
        signal: this.stopping.signal,
        ...(backoffMs === undefined ? {} : { backoffMs }),
        ...(silentForMs === undefined ? {} : { silentForMs })
      }),
      this.repeat(() => this.catchUp(), this.options.readMs ?? 1_500),
      this.repeat(() => this.takeMessages(), this.options.tickMs ?? 250),
      this.repeat(() => this.takePresses(), this.options.tickMs ?? 250),
      this.repeat(() => this.show(), this.options.tickMs ?? 250),
      this.repeat(() => this.recheckWaiting(), RECHECK_MS)
    ])
  }

  async stop(): Promise<void> {
    this.stopping.abort()
    await this.running
  }

  private async repeat(run: () => Promise<void>, everyMs: number): Promise<void> {
    const { signal } = this.stopping
    const { log, botId: bot, landMs = 5_000 } = this.options
    while (!signal.aborted) {
      let wait = everyMs
      try {
        await run()
      } catch (error) {
        if (signal.aborted) {
          return
        }
        if (error instanceof SlackError) {
          log('slack-error', { bot, ...error.facts })
          wait = Math.max(everyMs, error.badToken ? 60_000 : landMs)
        } else {
          const { name, code, stack } = error as NodeJS.ErrnoException
          const at = stack?.split('\n').find((line) => line.startsWith('    at '))?.trim()
          log('error', { bot, name, code, at })
          wait = Math.max(everyMs, landMs)
        }
      }
      await sleep(wait, undefined, { signal }).catch(() => {})
    }
  }

  // --- From Slack ---

  private keep(payload: SlackAnswer): void {
    const { app } = this
    const { botId, log } = this.options
    if (!app) {
      return
    }
    const press = readSlackPress(payload, app)
    if (press && this.options.store.bot(botId)?.owner !== press.userId) {
      // Of no use whatever comes of it, so it isn't kept, and can't hold up the owner's.
      void this.note(press, 'owner_only')
    } else if (press && this.slack.receivePress(botId, press, this.now())) {
      const { channel, messageTs, action } = press
      log('slack-press', { bot: botId, channel, ts: messageTs, action })
    }
    const at = timeOf(payload, app)
    this.options.store.tx(() => {
      if (this.hear(payload, app)) {
        if (this.live.size > 5_000) {
          this.live.clear()
        }
        this.live.add(`${payload.event.channel}:${at}`)
      }
      if (at && !this.round) {
        this.slack.readUpTo(botId, slackTime(Number(at) * 1000 - OVERLAP_MS))
      }
    })
  }

  private readMessage(payload: SlackAnswer, app: SlackApp, inAnyThread = false) {
    const { botId } = this.options
    return readSlackEvent(payload, app, {
      mayAsk: (userId) => this.slack.mayAsk(botId, userId),
      takesPart: (channel, thread, ts) =>
        inAnyThread || this.slack.takesPart(botId, app, channel, thread, ts)
    })
  }

  /**
   * Keeps a message for the bot; true when it is new. Of any other only its time is kept: read again later,
   * changed or under other rights by then, it must not pass for one that was missed.
   */
  private hear(payload: SlackAnswer, app: SlackApp, kind?: InboxMessage['kind']): boolean {
    const { botId, log } = this.options
    const message = this.readMessage(payload, app)
    if (message) {
      const { channel, ts, threadTs, text } = message
      const called = threadTs !== null && this.slack.takesPart(botId, app, channel, threadTs, ts)
      const isNew = this.slack.receive(botId, { ...message, kind: kind ?? message.kind }, this.now(), called)
      if (isNew) {
        log('slack-message', { bot: botId, channel, ts, may: text === null ? 'no' : 'yes' })
      }
      return isNew
    }
    const ts = timeOf(payload, app)
    const { channel, hidden, edited } = payload.event ?? {}
    // An edit comes after the message itself; if that was missed, it is still to be read.
    if (ts && typeof channel === 'string' && !hidden && !edited) {
      const thread = this.readMessage(payload, app, true)?.threadTs ?? null
      this.slack.dismiss(botId, channel, ts, thread, this.now())
    }
    return false
  }

  /** `upTo`: until when nothing was missed, by Slack's clock; without it that stays as it was. */
  private endRound(upTo?: number): void {
    if (upTo) {
      this.slack.readUpTo(this.options.botId, slackTime(upTo))
    }
    this.round = null
    this.waits.clear()
  }

  /**
   * Reads what was missed before the last connection, a call at a time, and keeps it as if it had just
   * come. How far that was is noted only once all is read, so whatever ends this, the next connection
   * starts from the same point; what was kept by then is known, and isn't kept twice.
   */
  private async catchUp(): Promise<void> {
    const { store, botId, log } = this.options
    const { round } = this
    const bot = store.bot(botId)
    if (round?.connected === false || !bot?.slack || !bot.connected) {
      return
    }
    if (bot.readTo === null) {
      // New in Slack: what was said before is not for it.
      await this.tryRead('read:list', async () => {
        const { slackNow } = await this.call('auth.test')
        if (!slackNow) {
          throw new SlackError('auth.test', 'no_date', true)
        }
        // The header leaves out the part of a second.
        this.endRound(slackNow + 1_000)
      })
      return
    }
    if (!round) {
      return
    }
    // First where something new waits for what came before it.
    const waiting = this.slack.waitingMessages(botId).filter((message) => this.isAhead(message))
    for (const { channel, threadTs, kind } of waiting) {
      const key = placeKey(channel, threadTs)
      round.add(channel, threadTs, kind)
      this.waits.set(key, this.waits.get(key) ?? this.now())
    }
    // A thread nothing waits in comes after its channel, which tells when the bot came there.
    const isDue = ({ key, channel, thread }: Place): boolean =>
      !this.isHeld(key) &&
      !this.isHeld(readMethod(thread)) &&
      !(thread && !this.waits.has(key) && round.todo.has(placeKey(channel, null)))
    const place =
      waiting.map(({ channel, threadTs }) => round.todo.get(placeKey(channel, threadTs))!).find(isDue) ??
      [...round.todo.values()].find(isDue)
    if (place) {
      await this.read(round, place, bot.readTo)
    } else if (!round.listed) {
      await this.tryRead('read:list', () => this.listPlaces(round, bot.slack!))
    } else if (!round.todo.size) {
      this.endRound(round.since && round.since - OVERLAP_MS)
      log('slack-caught-up', { bot: botId, taken: round.taken, tooOld: round.tooOld.size })
    }
  }

  private async tryRead(key: string, run: () => Promise<void>): Promise<void> {
    if (!this.isHeld(key)) {
      try {
        await run()
        this.held.delete(key)
      } catch (error) {
        this.hold(key, error)
      }
    }
  }

  /** Whether what was said before a message in its thread, or direct messages, may still have to be read.
   *  One of someone who may not ask only gets a note. */
  private isAhead({ channel, threadTs, ts, text }: InboxMessage): boolean {
    const { round } = this
    const bot = this.options.store.bot(this.options.botId)
    if (!round || !bot?.connected || bot.readTo === null || !(threadTs || channel.startsWith('D'))) {
      return false
    }
    const key = placeKey(channel, threadTs)
    const waited = this.now() - (this.waits.get(key) ?? this.now())
    return text !== null && ts > bot.readTo && !round.done.has(key) && waited < DROPPED_AFTER_MS
  }

  /** The conversations the bot is in and may work in, of the kinds its limits name and its permissions show. */
  async channels(app: SlackApp) {
    const { scopes = [] } = await this.call('auth.test')
    const kinds = Object.entries(READING).filter(
      ([kind]) => !app.channels.length || app.channels.some((each) => (each === 'dm') === (kind === 'im'))
    )
    const types = kinds.filter(([, needed]) => !lackingOf(needed, scopes).length)
    const channels: SlackAnswer[] = []
    let cursor: string | undefined
    do {
      const answer = types.length
        ? await this.call('users.conversations', {
            types: types.map(([kind]) => kind).join(),
            exclude_archived: true,
            limit: 200,
            cursor
          })
        : {}
      channels.push(...(Array.isArray(answer.channels) ? answer.channels : []))
      cursor = answer.response_metadata?.next_cursor || undefined
    } while (cursor)
    return {
      scopes: scopes as string[],
      kinds,
      /** Permissions without which some of its channels aren't listed. */
      unlisted: kinds.flatMap(([kind, needed]) => (kind === 'im' ? [] : lackingOf(needed, scopes))).join(', '),
      channels: channels.filter((info) => hears(app, String(info.id)) && channelTrouble(info) === null)
    }
  }

  /** Finds the conversations the bot is in, and its threads there. */
  private async listPlaces(round: Round, app: SlackApp): Promise<void> {
    const { botId, log } = this.options
    const { scopes, kinds, channels } = await this.channels(app)
    const lacking = kinds.flatMap(([, needed]) => lackingOf(needed, scopes)).join()
    if (lacking && lacking !== this.lacking) {
      log('slack-catch-up-limited', { bot: botId, needed: lacking })
    }
    this.lacking = lacking
    const talks = this.slack.talks(botId)
    const places = new Map<string, InboxMessage['kind']>()
    if (scopes.includes('im:history')) {
      // Slack lists these only with im:read; those the bot was asked in are on record.
      talks.forEach(({ channel }) => channel.startsWith('D') && places.set(channel, 'direct_message'))
    }
    for (const info of channels) {
      places.set(String(info.id), info.is_im ? 'direct_message' : info.is_private ? 'private_channel' : 'public_channel')
    }
    const heard = [...places].filter(([channel]) => hears(app, channel))
    heard.forEach(([channel, kind]) => round.add(channel, null, kind))
    for (const { channel, threadTs, activeAt } of talks) {
      if (threadTs && places.has(channel) && hears(app, channel) && this.now() - activeAt < THREAD_QUIET_MS) {
        round.add(channel, threadTs, places.get(channel)!)
      }
    }
    round.listed = true
  }

  private async read(round: Round, place: Place, readTo: string): Promise<void> {
    const { key, thread } = place
    let isLast = false
    try {
      isLast = await this.readPage(round, place, readTo)
      this.held.delete(key)
      this.held.delete(readMethod(thread))
    } catch (error) {
      if (!isGone(error)) {
        this.hold(error instanceof SlackError && error.retryMs ? readMethod(thread) : key, error)
        return
      }
      this.options.log('slack-error', { bot: this.options.botId, ...error.facts })
      isLast = true
    }
    if (isLast) {
      round.todo.delete(key)
      round.done.add(key)
      this.waits.delete(key)
    }
  }

  /** Slack gives a channel from its end and a thread from its start. The next page starts by time, where this
   *  one ended: a cursor together with `oldest` is known to leave out replies. Returns whether it was the last. */
  private async readPage(round: Round, place: Place, readTo: string): Promise<boolean> {
    const { channel, thread, kind, from } = place
    const method = readMethod(thread)
    const answer = await this.call(method, {
      channel,
      ...(thread ? { ts: thread, oldest: from ?? readTo, limit: 1_000 } : { oldest: readTo, latest: from, limit: 200 })
    })
    const { app } = this
    if (!Array.isArray(answer.messages)) {
      throw new SlackError(method, 'no_messages', true)
    }
    // A thread's first message comes whatever its age, and with each page.
    const messages = answer.messages
      .filter(({ ts }) => typeof ts === 'string' && ts > ((thread && from) || readTo) && (thread || !from || ts < from))
      .sort((one, other) => (one.ts < other.ts ? -1 : 1))
    // What was said before the bot was there was never sent to it.
    const joined = messages.findLast(({ subtype, user }) => JOINED.has(subtype) && user === app?.botUserId)
    if (joined) {
      round.joined.set(channel, joined.ts)
    }
    const start = round.joined.get(channel) ?? ''
    const now = answer.slackNow ?? this.now()
    const isOld = (ts: string): boolean => now - Number(ts) * 1000 > TOO_OLD_MS
    this.options.store.tx(() => {
      for (const message of app ? messages.filter(({ ts }) => ts > start) : []) {
        const { ts, reply_count: replies, latest_reply: latest } = message
        // Slack lists a channel without what was said in its threads.
        if (!thread && replies && !(latest <= readTo || isOld(latest))) {
          round.add(channel, ts, kind)
        }
        const event = asEvent(message, app!, channel)
        if (!isOld(ts)) {
          round.taken += Number(this.hear(event, app!, kind))
        } else if (this.readMessage(event, app!)?.text && !this.slack.knows(this.options.botId, channel, ts)) {
          round.tooOld.add(`${channel}:${ts}`)
        }
      }
    })
    if (joined || !(answer.has_more || answer.response_metadata?.next_cursor)) {
      return true
    }
    const end = messages.at(thread ? -1 : 0)?.ts
    if (!end) {
      throw new SlackError(method, 'empty_page', true)
    }
    place.from = end
    return false
  }

  private async takeMessages(): Promise<void> {
    const { botId, log } = this.options
    await this.each(
      this.slack.waitingMessages(botId).filter((message) => !this.isAhead(message)),
      ({ channel, threadTs, ts }) => `in:${channel}:${threadTs ?? (channel.startsWith('D') ? '' : ts)}`,
      async (message) => {
        try {
          await this.take(message)
        } catch (error) {
          // Better never than long after its author stopped waiting.
          if (this.now() - message.receivedAt > DROPPED_AFTER_MS && error instanceof SlackError) {
            this.slack.handle(botId, message, () => {})
            log('slack-message-dropped', { bot: botId, channel: message.channel, code: error.code })
          }
          throw error
        }
      }
    )
  }

  private async takePresses(): Promise<void> {
    await this.each(
      this.slack.waitingPresses(this.options.botId),
      ({ channel, messageTs }) => `press:${channel}:${messageTs}`,
      (press) => this.takePress(press)
    )
  }

  /** Acts on a press as the command line's `answer` and `stop` do. The button only names an option or a turn:
   *  whose question it is, whether it is open and offers that, comes from the database. */
  private async takePress(press: WaitingPress): Promise<void> {
    const { store, botId, log } = this.options
    const { channel, messageTs, userId, action, value } = press
    const { app } = this
    const drop = (): boolean => this.slack.handlePress(botId, press, () => {})
    const pressedAt = Math.min(Math.floor(Number(press.actionTs) * 1000), press.receivedAt)
    const goodUntil = pressedAt + PRESS_GOOD_MS
    if (!app) {
      drop()
      return
    }
    if (this.now() < goodUntil) {
      if (this.slack.mayBeUnconfirmed(botId, channel, messageTs)) {
        return
      }
      const { member } = await this.person(app, userId, 0)
      const isHere = member && (channel.startsWith('D') || (await this.isIn(channel, userId)))
      if (!isHere || (await this.barred(channel, 'speak'))) {
        drop()
        return
      }
    }
    try {
      const taken = this.slack.handlePress(botId, press, () => {
        // Slack may have taken its time over the questions above.
        if (this.now() >= goodUntil) {
          throw new Refused('pressed too long ago', 'late')
        }
        if (action === 'stop') {
          const externalId = this.slack.statusAt(botId, channel, messageTs)
          if (!externalId) {
            throw new Refused('not the message shown now', 'not_running')
          }
          return store.cancel(externalId, userId, this.now(), value, goodUntil)
        }
        const asked = this.slack.promptAt(botId, channel, messageTs)
        if (!asked) {
          throw new Refused('no open question there', 'closed')
        }
        const { externalId: conversation, prompt } = asked
        const option = buttonsOf(prompt).find(({ id }) => buttonValue(id) === value)
        if (!option) {
          // Shown by a version that put something else in its buttons; the card is drawn anew.
          throw new Refused('not an option shown there now', 'late')
        }
        const { promptId } = prompt
        const given = { conversation, userId, optionId: option.id, promptId, pressedAt }
        return store.answer(given, this.now(), goodUntil)
      })
      if (taken) {
        log('slack-press-taken', { bot: botId, channel, ts: messageTs, action })
      }
    } catch (error) {
      if (!(error instanceof Refused)) {
        throw error
      }
      if (drop()) {
        await this.note(press, error.code, true)
      }
    }
  }

  /** Does each in turn. One that Slack fails is tried again later, and only those of its key wait for it. */
  private async each<T>(
    items: readonly T[],
    keyOf: (item: T) => string,
    run: (item: T) => Promise<void>
  ): Promise<void> {
    const waiting = new Set<string>()
    for (const item of items) {
      const key = keyOf(item)
      if (this.stopping.signal.aborted) {
        return
      }
      if (waiting.has(key) || this.isHeld(key)) {
        waiting.add(key)
        continue
      }
      try {
        await run(item)
        this.held.delete(key)
      } catch (error) {
        this.hold(key, error)
        waiting.add(key)
      }
    }
  }

  private isHeld(key: string): boolean {
    return (this.held.get(key)?.until ?? 0) > this.now()
  }

  /** Puts off the next try of what Slack failed. Throws anything else, and what no other try can mend. */
  private hold(key: string, error: unknown): void {
    const { log, botId: bot, landMs = 5_000 } = this.options
    if (!(error instanceof SlackError) || error.badToken || this.stopping.signal.aborted) {
      throw error
    }
    const tries = (this.held.get(key)?.tries ?? 0) + 1
    const wait = Math.max(error.retryMs, Math.min(MAX_HOLD_MS, landMs * 2 ** Math.min(tries - 1, 10)))
    if (this.held.size > 5_000) {
      this.held.clear()
    }
    this.held.set(key, { until: this.now() + wait, tries })
    log('slack-error', { bot, ...error.facts })
  }

  private async take(message: InboxMessage): Promise<void> {
    const { store, botId, log } = this.options
    const { app } = this
    const { channel, ts, threadTs, userId, text, mentioned, kind } = message
    if (!app) {
      return this.slack.handle(botId, message, () => {})
    }
    if (this.now() - Number(ts) * 1000 > TOO_OLD_MS) {
      // Kept before the server stopped, or while Slack failed.
      this.slack.handle(botId, message, () => {})
      log('slack-message-dropped', { bot: botId, channel, code: 'too_old' })
      return
    }
    // Being on the list isn't enough: guests and people from other companies may not ask.
    const person = text === null ? null : await this.person(app, userId)
    let refused: RefusalCode | null = null
    if (text === null || !person?.member) {
      // Listed but not a member, so no longer one: what else they asked goes too.
      this.slack.handle(botId, message, () => person && store.takeBack(botId, userId))
      refused = 'not_allowed'
    } else {
      // Direct messages outside a thread are one conversation; in a channel each message starts a thread.
      const direct = kind === 'direct_message'
      const root = threadTs ?? (direct ? null : ts)
      const context = threadTs ? await this.context(app, message, threadTs) : []
      // One that was missed, or kept before a stop, may be of someone who has left since.
      if (!direct && !this.live.has(`${channel}:${ts}`) && !(await this.isIn(channel, userId))) {
        return this.slack.handle(botId, message, () => {})
      }
      // Asked last: its channels may have been narrowed since the message came, or this one shared.
      if (await this.barred(channel, 'hear')) {
        return this.slack.handle(botId, message, () => {})
      }
      try {
        this.slack.handle(botId, message, () =>
          store.ask(
            {
              botId,
              userId,
              text,
              slack: {
                externalId: conversationId(app, channel, root),
                channel,
                threadTs: root,
                ts,
                place: kind,
                name: person.name,
                mentioned,
                bare: mentioned && text === BARE_MENTION_TEXT,
                context
              }
            },
            this.now()
          )
        )
      } catch (error) {
        // One the contract can't carry never will; anything else may work the next time.
        if (!(error instanceof Refused || error instanceof ZodError)) {
          throw error
        }
        // The refusal undid the whole step, so the message is marked handled on its own.
        this.slack.handle(botId, message, () => {})
        refused = error instanceof Refused ? error.code : 'other'
      }
    }
    if (refused) {
      await this.note(message, refused)
    }
  }

  /** Tells one person, and only them, why nothing happens; once in a while, so no one can make it noisy. */
  private async note(
    { channel, userId, threadTs }: Pick<InboxMessage, 'channel' | 'userId' | 'threadTs'>,
    code: RefusalCode,
    always = false
  ): Promise<void> {
    const key = `${code}:${channel}:${userId}`
    const last = this.noted.get(key)
    if (!always && last !== undefined && this.now() - last < NOTE_AGAIN_MS) {
      return
    }
    if (this.noted.size > 1_000) {
      this.noted.clear()
    }
    this.noted.set(key, this.now())
    try {
      if (await this.barred(channel, 'hear')) {
        return
      }
      await this.call('chat.postEphemeral', {
        channel,
        user: userId,
        text: NOTES[code],
        thread_ts: threadTs ?? undefined
      })
    } catch (error) {
      this.options.log('slack-error', { bot: this.options.botId, ...(error as SlackError).facts })
    }
  }

  /** Who someone is. A member is a full member of the bot's own workspace, and a person. */
  async person(app: SlackApp, userId: string, maxAge = PERSON_KNOWN_MS): Promise<Person> {
    const known = this.people.get(userId)
    if (known && this.now() - known.at < maxAge) {
      return known
    }
    let user: SlackAnswer = {}
    try {
      user = (await this.call('users.info', { user: userId })).user ?? {}
    } catch (error) {
      // Not known to Slack is not a member; not reachable is not an answer.
      if (!isRefusal(error)) {
        throw error
      }
    }
    const person = { name: namesOf(user)[0], member: isMember(user, app.teamId, userId), at: this.now() }
    if (this.people.size > 5_000) {
      this.people.clear()
    }
    this.people.set(userId, person)
    return person
  }

  /**
   * The workspace's full members, for a search. Slack has no search by name, so everyone is read, a few pages
   * at a time: a search that ends before the list does says so, and the next one goes on from there.
   */
  async members(): Promise<{ members: Member[]; complete: boolean }> {
    this.reading ??= this.readDirectory().finally(() => (this.reading = undefined))
    await this.reading
    const { members, cursor } = this.directory
    return { members: [...members.values()], complete: cursor === undefined }
  }

  private async readDirectory(): Promise<void> {
    const { app } = this
    if (this.directory.cursor === undefined && this.now() - this.directory.at > DIRECTORY_KNOWN_MS) {
      this.directory = { members: new Map(), cursor: '', at: 0 }
    }
    const { directory } = this
    // Orca waits 15 seconds for an answer.
    const until = performance.now() + 8_000
    for (let page = 0; app && directory.cursor !== undefined && page < 10 && performance.now() < until; page++) {
      let answer: SlackAnswer
      try {
        answer = await this.call('users.list', { limit: 200, cursor: directory.cursor || undefined })
      } catch (error) {
        if (error instanceof SlackError && error.code === 'invalid_cursor') {
          directory.cursor = ''
          continue
        }
        // What is known already is still of use.
        if (error instanceof SlackError && directory.members.size && !error.badToken) {
          this.options.log('slack-error', { bot: this.options.botId, ...error.facts })
          return
        }
        throw error
      }
      for (const user of Array.isArray(answer.members) ? answer.members : []) {
        const id = String(user.id)
        if (isMember(user, app.teamId, id)) {
          const names = namesOf(user)
          const avatar = user.profile?.image_72
          directory.members.set(id, {
            id,
            name: names[0] ?? id,
            names,
            ...(typeof avatar === 'string' && avatar.startsWith('https://') ? { avatarUrl: avatar } : {})
          })
        }
      }
      directory.cursor = answer.response_metadata?.next_cursor || undefined
      directory.at = this.now()
    }
  }

  /**
   * Why the bot may not hear or speak in a channel at this moment, or null when it may. Asked before each
   * thing it shows there; before its words, Slack is asked anew. Throws when Slack doesn't say, and then
   * nothing may be shown yet.
   */
  async barred(channel: string, to: 'hear' | 'speak'): Promise<string | null> {
    const { store, botId } = this.options
    const isOff = (): boolean => {
      const bot = store.bot(botId)
      return !bot?.slack || !bot.connected || !hears(bot.slack, channel)
    }
    const { app } = this
    const maxAge = to === 'speak' ? 0 : PLACE_KNOWN_MS
    if (!app || isOff()) {
      return 'bot_is_off_here'
    }
    if (!channel.startsWith('D')) {
      if (!(await this.isOpen(channel, maxAge))) {
        return 'channel_not_for_bots'
      }
    } else if (to === 'speak') {
      const asker = this.slack.lastAsker(botId, channel)
      const may = asker && (await this.person(app, asker, maxAge)).member
      if (!may || !this.slack.mayAsk(botId, asker)) {
        return 'asker_lost_access'
      }
    }
    // The answers above took time.
    return isOff() ? 'bot_is_off_here' : null
  }

  /** Whether a channel is this workspace's own, and the bot is in it. */
  private async isOpen(channel: string, maxAge: number): Promise<boolean> {
    const known = this.places.get(channel)
    if (known && this.now() - known.at < maxAge) {
      return known.open
    }
    let open = false
    let name = ''
    try {
      const { channel: info } = await this.call('conversations.info', { channel })
      open = info?.id === channel && info.is_member !== false && channelTrouble(info) === null
      name = open && typeof info.name === 'string' ? clean(info.name) : ''
    } catch (error) {
      if (!isRefusal(error) || error.code === 'missing_scope') {
        throw error instanceof SlackError && error.code === 'missing_scope'
          ? new SlackError(error.method, error.code, true, 0, error.needed)
          : error
      }
    }
    this.places.set(channel, { open, name, at: this.now() })
    return open
  }

  /** What an open channel is called, once Slack was asked about it. */
  nameOf(channel: string): string {
    return this.places.get(channel)?.name ?? ''
  }

  /** What was said in the thread that the chat hasn't seen, each under whose words they are. */
  private async context(
    app: SlackApp,
    { channel, ts: until, receivedAt }: InboxMessage,
    thread: string
  ): Promise<ConnectorContextItem[]> {
    const { botId } = this.options
    const { since, asked, notices } = this.slack.seenInThread(botId, app, channel, thread)
    const said: SlackAnswer[] = []
    let more = false
    try {
      let cursor: string | undefined
      for (let page = 0; page < 5; page++) {
        const answer = await this.call('conversations.replies', {
          channel,
          ts: thread,
          latest: until,
          oldest: since ?? undefined,
          limit: 200,
          cursor
        })
        said.push(...(Array.isArray(answer.messages) ? answer.messages : []))
        cursor = answer.response_metadata?.next_cursor || undefined
        more = cursor !== undefined
        if (!cursor) {
          break
        }
      }
    } catch (error) {
      const tooLong = error instanceof SlackError && this.now() - receivedAt > UNREAD_AFTER_MS
      if (!isRefusal(error) && !tooLong) {
        throw error
      }
      return [{ kind: 'unreadable' }]
    }
    const unseen = said.filter(
      ({ ts, text }) =>
        typeof ts === 'string' &&
        typeof text === 'string' &&
        text.trim() &&
        ts < until &&
        (since === null || ts > since) &&
        !asked.has(ts) &&
        !notices.has(ts)
    )
    const items: ConnectorContextItem[] = []
    for (const { user, bot_id: bot, bot_profile: profile, text: words, ...rest } of unseen.slice(
      -MAX_CONTEXT
    )) {
      const text = plainText(String(words)).slice(0, MAX_CONTEXT_CHARS)
      if (bot || rest.app_id || typeof user !== 'string') {
        // The bot's own posts are in its chat already, unless this starts a new one.
        if (user !== app.botUserId || since === null) {
          const name = clean(String(profile?.name ?? '')).slice(0, 80)
          items.push({ kind: 'bot', ...(name ? { name } : {}), text })
        }
        continue
      }
      const person = await this.person(app, user)
      const theirs = rest.user_team ?? rest.source_team ?? rest.team ?? app.teamId
      const may = person.member && theirs === app.teamId && this.slack.mayAsk(botId, user)
      items.push({
        kind: may ? 'earlier' : 'no_access',
        userId: user,
        ...(person.name ? { name: person.name } : {}),
        text
      })
    }
    return more || unseen.length > MAX_CONTEXT ? [{ kind: 'more' }, ...items] : items
  }

  /** Access is lost without a word from Slack: someone deactivated or gone from the channel, the bot put
   *  out of it, the channel shared. What was asked while the bot's computer was away must not wake it. */
  private async recheckWaiting(): Promise<void> {
    const { store, botId, log } = this.options
    const { app } = this
    if (!app) {
      return
    }
    await this.each(
      this.slack.waitingAuthors(botId),
      ({ author, channel }) => `waiting:${channel}:${author}`,
      async ({ author, channel }) => {
        const { member } = await this.person(app, author, 0)
        if (!member) {
          store.takeBack(botId, author)
        } else if (channel.startsWith('D')) {
          return
        } else if (!(await this.isOpen(channel, PLACE_KNOWN_MS))) {
          store.takeBack(botId, undefined, channel)
        } else if (!(await this.isIn(channel, author))) {
          store.takeBack(botId, author, channel)
        } else {
          return
        }
        log('slack-access-lost', { bot: botId, channel })
      }
    )
  }

  private async isIn(channel: string, userId: string): Promise<boolean> {
    try {
      let cursor: string | undefined
      do {
        const answer = await this.call('conversations.members', { channel, limit: 1_000, cursor })
        if (Array.isArray(answer.members) && answer.members.includes(userId)) {
          return true
        }
        cursor = answer.response_metadata?.next_cursor || undefined
      } while (cursor)
    } catch (error) {
      if (!isGone(error)) {
        throw error
      }
    }
    return false
  }

  // --- To Slack ---

  /** Brings Slack in line with the database: replies, questions, reactions, "Working on it". */
  private async show(): Promise<void> {
    const { botId } = this.options
    if (!this.app) {
      return
    }
    const byThread = ({ externalId }: Thread): string => `out:${externalId}`
    await this.each(this.slack.waitingReplies(botId), byThread, (reply) => this.postReply(reply))
    await this.each(
      this.slack.livePrompts(botId, this.now()),
      ({ key }) => key,
      (prompt) => this.showPrompt(prompt)
    )
    await this.each(
      this.slack.staleReactions(botId),
      ({ id }) => `reaction:${id}`,
      async ({ id, channel, ts, shown, wanted }) => {
        if (shown) {
          await this.react('reactions.remove', channel, ts, shown)
          this.slack.reactionShown(id, '')
        }
        if (wanted) {
          await this.react('reactions.add', channel, ts, wanted)
          this.slack.reactionShown(id, wanted)
        }
      }
    )
    await this.each(
      this.slack.staleStatuses(botId, this.now()),
      ({ externalId }) => `status:${externalId}`,
      async (status) => {
        if (status.wanted) {
          if (!status.shown) {
            this.slack.statusShown(status.externalId, true)
          }
          await this.present(status.key, status, statusCard(status.says, status.turn))
          this.slack.statusSays(status)
        } else {
          await this.takeDown(status.key, status)
          this.slack.statusShown(status.externalId, false)
        }
      }
    )
  }

  /** Brings a question's card in line with how the question stands. */
  private async showPrompt(row: PromptRow): Promise<void> {
    const { store, botId } = this.options
    const bot = store.bot(botId)
    const { key, body, closed, answer, answeredWith } = row
    const open = row.open === 1
    const lost = row.lost === 1
    const prompt = JSON.parse(body) as Prompt
    const choice = prompt.kind !== 'unsupported' && prompt.options.find(({ id }) => id === answer?.optionId)?.label
    const chosen = answer && { choice: choice || 'an option without a name', by: answer.by }
    const unsure = answer?.unsure === 1
    const silent = !bot?.slack || !bot.connected || !hears(bot.slack, row.channel)
    // In someone else's direct messages the owner isn't there to press anything.
    const away = row.channel.startsWith('D') && this.slack.lastAsker(botId, row.channel) !== bot?.owner
    const state: PromptState =
      silent || (away && !takesWords(prompt))
        ? { at: 'off', open: open || lost }
        : closed === 'answered' && chosen
          ? { at: 'answered', ...chosen }
          : closed === 'elsewhere' && answeredWith
            ? { at: 'elsewhere', choice: answeredWith }
            : !open
              ? { at: 'closed', unsure, lost }
              : answer?.under && chosen
                ? { at: 'sending', ...chosen, unsure }
                : { at: 'open', last: !answer ? 'none' : unsure ? 'unsure' : 'failed', away, stop: row.stop === 1 }
    const card = promptCard(prompt, state)
    const looks = looksOf(card)
    const posted = this.slack.post(key)
    if (looks === row.shown || (silent && open && !posted)) {
      return
    }
    // The channel may have been shared since: then only that there is a question, or was.
    const barred = posted && state.at !== 'off' && (await this.barred(row.channel, 'speak'))
    if (barred) {
      const off = promptCard(prompt, { at: 'off', open: open || lost })
      if (looksOf(off) !== row.shown) {
        await this.present(key, row, off)
        this.slack.promptShown(row, open || lost ? looksOf(off) : 'final')
      }
      if (open) {
        // Tried again, less and less often, until the channel is open to it.
        throw new SlackError('chat.update', barred, false)
      }
      return
    }
    try {
      await this.present(key, row, card)
    } catch (error) {
      if (!(error instanceof SlackError && BAD_CARD.has(error.code))) {
        throw error
      }
      // The owner must still hear that the agent waits.
      this.options.log('slack-error', { bot: botId, ...error.facts })
      await this.present(key, row, promptCard(prompt, { at: 'off', open: open || lost }))
    }
    this.slack.promptShown(row, open || lost ? looks : 'final')
  }

  /** Makes a message of the bot's say what `card` does, posting it if there is none yet. Throws until Slack
   *  has it so. */
  private async present(key: string, thread: Thread, card: Card): Promise<void> {
    const before = this.slack.post(key)
    const ts = before?.ts ?? (await this.postOnce(key, thread, card))
    // An earlier try that did land may have had other words.
    if (!before || !ts) {
      return
    }
    try {
      await this.call('chat.update', {
        channel: thread.channel,
        ts,
        text: card.text,
        blocks: JSON.stringify(card.blocks),
        parse: 'none'
      })
    } catch (error) {
      if (!(isRefusal(error) && NO_MESSAGE.has(error.code))) {
        throw error
      }
      this.options.log('slack-error', { bot: this.options.botId, ...error.facts })
    }
  }

  private async postReply(reply: WaitingReply): Promise<void> {
    const text = replyText(reply)
    const parts = text === null ? [] : splitPosts(withFewMentions(withoutBroadcasts(text)))
    if (parts.length && !reply.key.startsWith('answer:')) {
      const { inTurn, lately } = this.slack.postedBefore(reply, this.now() - LATELY_MS)
      const own = reply.key.startsWith('reply:') ? inTurn : 0
      if (own + parts.length > MAX_POSTS_IN_TURN || lately + parts.length > MAX_POSTS_LATELY) {
        const window = lately + parts.length > MAX_POSTS_LATELY ? `lately` : `turn-${reply.turnId}`
        await this.postOnce(`limit:${reply.externalId}:${window}`, reply, TOO_MUCH)
        this.slack.replyDone(reply.id, false)
        return
      }
    }
    let posted = true
    for (const [index, part] of parts.entries()) {
      posted = (await this.postOnce(`reply:${reply.id}:${index}`, reply, part)) !== null
      if (!posted) {
        break
      }
    }
    this.slack.replyDone(reply.id, posted)
  }

  private async react(method: string, channel: string, timestamp: string, name: string): Promise<void> {
    // Taking its own reaction away is always right.
    if (method === 'reactions.add' && (await this.barred(channel, 'hear'))) {
      return
    }
    try {
      await this.call(method, { channel, timestamp, name: EMOJI[name] })
    } catch (error) {
      // Already there, already gone, or the message is: nothing left to do.
      if (!isRefusal(error)) {
        throw error
      }
      if (!['already_reacted', 'no_reaction', 'message_not_found'].includes(error.code)) {
        this.options.log('slack-error', { bot: this.options.botId, ...error.facts })
      }
    }
  }

  /**
   * Posts a message once, however often it is called for one key. Slack has no way to repeat a post
   * safely, so one whose result was lost is looked for in its thread first. Returns its ts, or null when
   * it can't be posted, or may not be any more. A card says how things stand, so for one that `throws`
   * instead: it is due as long as they do. So does a post an agent waits for, to be told why; and since Slack
   * may take one even later than it was looked for, that is never made again, but left to the agent.
   * `request`: what such a post was asked to be, kept with it.
   */
  async postOnce(
    key: string,
    thread: Thread,
    words: string | Card,
    request?: string
  ): Promise<string | null> {
    const { log, botId: bot, paceMs = 1_000 } = this.options
    const { externalId, channel, threadTs } = thread
    const before = this.slack.post(key)
    if (before) {
      const ts = before.ts ?? (await this.findLost(key, thread, before.started_at))
      if (ts !== null) {
        return ts || null
      }
      if (request) {
        throw new SlackError('chat.postMessage', 'post_not_found', false)
      }
    }
    const isCard = typeof words !== 'string'
    const throws = isCard || request !== undefined
    const barred = await this.barred(channel, 'speak')
    if (barred && throws) {
      throw new SlackError('chat.postMessage', barred, false)
    }
    this.slack.postStarted(key, externalId, this.now(), request)
    if (barred) {
      log('slack-not-posted', { bot, key, code: barred })
      this.slack.postGivenUp(key)
      return null
    }
    let answer: SlackAnswer
    try {
      answer = await this.call('chat.postMessage', {
        channel,
        thread_ts: threadTs ?? undefined,
        ...(isCard ? { text: words.text, blocks: JSON.stringify(words.blocks) } : { markdown_text: words }),
        // By which it is known again. Everyone in the workspace may read it, so it says nothing more.
        metadata: JSON.stringify({ event_type: POST_EVENT, event_payload: { key } }),
        link_names: false,
        // Slack fetching a link would tell its site what the bot wrote.
        unfurl_links: false,
        unfurl_media: false
      })
    } catch (error) {
      if (!(error instanceof SlackError) || error.unsure) {
        throw error
      }
      if (throws || !isRefusal(error)) {
        this.slack.postNeverLanded(key)
        throw error
      }
      log('slack-error', { bot, ...error.facts })
      this.slack.postGivenUp(key)
      return null
    }
    const ts = String(answer.ts)
    const others: unknown = answer.split_message_timestamps
    this.slack.postLanded(key, externalId, ts, Array.isArray(others) ? others.map(String) : [], this.now())
    log('slack-posted', { bot, key })
    await sleep(paceMs, undefined, { signal: this.stopping.signal }).catch(() => {})
    return ts
  }

  /**
   * Finds a post whose result was lost, by the key it carries. Null when it never landed; '' when that
   * can't be told, and then it isn't posted again.
   */
  private async findLost(key: string, thread: Thread, startedAt: number): Promise<string | null> {
    const { landMs = 5_000, log, botId: bot } = this.options
    const { externalId, channel, threadTs } = thread
    const wait = startedAt + landMs - this.now()
    if (wait > 0) {
      await sleep(Math.min(wait, landMs), undefined, { signal: this.stopping.signal })
    }
    // A minute of room for clocks that differ.
    const oldest = ((startedAt - 60_000) / 1000).toFixed(6)
    try {
      const where = { channel, oldest, limit: 200, include_all_metadata: true }
      const { messages } = threadTs
        ? await this.call('conversations.replies', { ...where, ts: threadTs })
        : await this.call('conversations.history', where)
      const unknown: SlackAnswer[] = (Array.isArray(messages) ? messages : []).filter(
        ({ user, ts }: SlackAnswer) =>
          user === this.app?.botUserId && ts > oldest && !this.slack.isOnRecord(externalId, ts)
      )
      const found = unknown.find(({ metadata }) => metadata?.event_payload?.key === key)
      if (!found) {
        // A post of ours that Slack shows without its key could be this one.
        if (unknown.some(({ metadata }) => metadata?.event_type !== POST_EVENT)) {
          throw new SlackError('chat.postMessage', 'post_without_key', false)
        }
        return null
      }
      this.slack.postLanded(key, externalId, found.ts, [], this.now())
      return found.ts
    } catch (error) {
      if (!isRefusal(error)) {
        throw error
      }
      log('slack-post-unknown', { bot, key, code: error.code })
      this.slack.postGivenUp(key)
      return ''
    }
  }

  private async takeDown(key: string, thread: Thread): Promise<void> {
    const post = this.slack.post(key)
    const ts = post && (post.ts ?? (await this.findLost(key, thread, post.started_at)))
    if (!ts) {
      return
    }
    try {
      await this.call('chat.delete', { channel: thread.channel, ts })
    } catch (error) {
      if (!isRefusal(error)) {
        throw error
      }
      if (error.code !== 'message_not_found') {
        this.options.log('slack-error', { bot: this.options.botId, ...error.facts })
      }
    }
  }
}

/** Why a channel is no place for a bot, as conversations.info tells of it, or null. */
export function channelTrouble(info: SlackAnswer): string | null {
  // Pending: invited, and maybe not yet accepted. Shared within one organization is not outside it.
  if (info.is_ext_shared || info.is_pending_ext_shared || (info.is_shared && info.is_org_shared !== true)) {
    return 'is shared with another company'
  }
  return info.is_mpim ? 'is a group direct message' : info.is_archived ? 'is archived' : null
}

/** Fails closed: a field Slack leaves out counts against them. */
export function isMember(user: SlackAnswer, teamId: string, userId: string): boolean {
  return (
    user.id === userId &&
    user.team_id === teamId &&
    user.deleted === false &&
    user.is_bot === false &&
    user.is_restricted === false &&
    user.is_ultra_restricted === false &&
    !user.is_stranger &&
    !user.is_external &&
    !user.is_workflow_bot &&
    userId !== 'USLACKBOT'
  )
}

const lackingOf = (needed: string[], scopes: string[]): string[] => needed.filter((scope) => !scopes.includes(scope))

/** What someone is called in Slack, the name shown there first. */
export const namesOf = (user: SlackAnswer): string[] =>
  [user.profile?.display_name, user.profile?.real_name, user.real_name, user.name]
    .map((each) => (typeof each === 'string' ? clean(each).slice(0, 80) : ''))
    .filter(Boolean)

export const clean = (name: string): string => name.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim()
