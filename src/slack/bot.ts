// One bot in Slack. What Slack sends is kept in the database before it is acknowledged, and what the bot
// says is read from there, so either side of this can stop at any point and pick up where it was.
import { setTimeout as sleep } from 'node:timers/promises'
import { ZodError } from 'zod'
import { BARE_MENTION_TEXT, type ConnectorContextItem } from '../contract/delivery-messages.js'
import type { Log } from '../host/server.js'
import { conversationId, SlackStore, type InboxMessage, type Thread } from '../store/slack-store.js'
import { Refused, type RefusalCode, type SlackApp, type Store } from '../store/store.js'
import { slackApi, SlackError, type SlackAnswer, type SlackCall } from './api.js'
import { hears, readSlackEvent } from './events.js'
import { runSocket } from './socket.js'
import { replyText, splitPosts, withoutBroadcasts } from './text.js'

export const SLACK_API = 'https://slack.com/api/'
export type SlackTokens = { bot: string; app: string }

const WORKING = '_Working on it…_'
const QUESTION = '_The agent has a question. Answer it in Orca and it will go on._'
const NOTES: Record<RefusalCode, string> = {
  not_allowed: "You can't ask this bot. Its owner decides who can.",
  not_connected: "This bot isn't connected in Orca yet.",
  not_listed: "This bot isn't available in Orca right now.",
  bad_length: 'That message is too long for this bot.',
  too_many: 'You have sent this bot many messages in a short time. Try again in a few minutes.',
  other: "This bot couldn't take your message."
}
const NOTE_AGAIN_MS = 10 * 60_000
const PERSON_KNOWN_MS = 5 * 60_000
const RECHECK_MS = 5 * 60_000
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
  backoffMs?: number
  silentForMs?: number
}

type Person = { name: string | undefined; member: boolean; at: number }

export class SlackBot {
  private readonly slack: SlackStore
  private readonly call: SlackCall
  private readonly stopping = new AbortController()
  private readonly people = new Map<string, Person>()
  private readonly noted = new Map<string, number>()
  private readonly now: () => number
  private running: Promise<unknown> = Promise.resolve()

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
  private get app(): SlackApp | null {
    return this.options.store.bot(this.options.botId)?.slack ?? null
  }

  start(): void {
    const { app } = this
    if (!app) {
      return
    }
    const { botId, tokens, log, backoffMs, silentForMs } = this.options
    const open = this.api(tokens.app)
    this.running = Promise.all([
      runSocket({
        open: async () => String((await open('apps.connections.open')).url),
        appId: app.appId,
        keep: (payload) => this.keep(payload),
        log: (event, facts) => log(event, { bot: botId, ...facts }),
        signal: this.stopping.signal,
        ...(backoffMs === undefined ? {} : { backoffMs }),
        ...(silentForMs === undefined ? {} : { silentForMs })
      }),
      this.repeat(() => this.takeMessages(), this.options.tickMs ?? 250),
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
          log('slack-error', { bot, method: error.method, code: error.code })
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
    const message = readSlackEvent(payload, app, {
      mayAsk: (userId) => this.slack.mayAsk(botId, userId),
      takesPart: (channel, thread) => this.slack.takesPart(botId, app, channel, thread)
    })
    if (message && this.slack.receive(botId, message, this.now())) {
      const { channel, ts, text } = message
      log('slack-message', { bot: botId, channel, ts, may: text === null ? 'no' : 'yes' })
    }
  }

  private async takeMessages(): Promise<void> {
    const { botId } = this.options
    for (let next; (next = this.slack.nextMessage(botId)) && !this.stopping.signal.aborted; ) {
      await this.take(next)
    }
  }

  private async take(message: InboxMessage): Promise<void> {
    const { store, botId } = this.options
    const { app } = this
    const { channel, ts, threadTs, userId, text, mentioned, kind } = message
    if (!app) {
      return this.slack.handle(botId, message, () => {})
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
      const root = threadTs ?? (kind === 'direct_message' ? null : ts)
      const context = threadTs ? await this.context(app, channel, threadTs, ts) : []
      // Its channels may have been narrowed since the message came.
      if (!this.app || !hears(this.app, channel)) {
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
  private async note({ channel, userId, threadTs }: InboxMessage, code: RefusalCode): Promise<void> {
    const key = `${code}:${channel}:${userId}`
    const last = this.noted.get(key)
    if (last !== undefined && this.now() - last < NOTE_AGAIN_MS) {
      return
    }
    if (this.noted.size > 1_000) {
      this.noted.clear()
    }
    this.noted.set(key, this.now())
    try {
      await this.call('chat.postEphemeral', {
        channel,
        user: userId,
        text: NOTES[code],
        thread_ts: threadTs ?? undefined
      })
    } catch (error) {
      const failed = error as SlackError
      this.options.log('slack-error', {
        bot: this.options.botId,
        method: failed.method,
        code: failed.code
      })
    }
  }

  /** Who someone is. A member is a full member of the bot's own workspace, and a person. */
  private async person(app: SlackApp, userId: string, fresh = false): Promise<Person> {
    const known = this.people.get(userId)
    if (known && !fresh && this.now() - known.at < PERSON_KNOWN_MS) {
      return known
    }
    let user: SlackAnswer = {}
    try {
      user = (await this.call('users.info', { user: userId })).user ?? {}
    } catch (error) {
      // Not known to Slack is not a member; not reachable is not an answer.
      if (!(error instanceof SlackError) || error.unsure || error.badToken) {
        throw error
      }
    }
    const name = [user.profile?.display_name, user.profile?.real_name, user.real_name, user.name]
      .map((each) => (typeof each === 'string' ? clean(each).slice(0, 80) : ''))
      .find(Boolean)
    const person = { name, member: isMember(user, app.teamId, userId), at: this.now() }
    if (this.people.size > 5_000) {
      this.people.clear()
    }
    this.people.set(userId, person)
    return person
  }

  /** What was said in the thread that the chat hasn't seen, each under whose words they are. */
  private async context(
    app: SlackApp,
    channel: string,
    thread: string,
    until: string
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
      if (!(error instanceof SlackError) || error.unsure || error.badToken) {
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
      const text = String(words).slice(0, MAX_CONTEXT_CHARS)
      if (bot || typeof user !== 'string') {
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

  /** People lose access without a word from Slack: someone deactivated, or no longer in the channel.
   *  What they asked while the bot's computer was away must not wake it. */
  private async recheckWaiting(): Promise<void> {
    const { store, botId, log } = this.options
    const { app } = this
    if (!app) {
      return
    }
    for (const { author, channel } of this.slack.waitingAuthors(botId)) {
      const { member } = await this.person(app, author, true)
      if (!member || !(await this.isIn(channel, author))) {
        store.takeBack(botId, author, member ? channel : undefined)
        log('slack-access-lost', { bot: botId, channel })
      }
    }
  }

  private async isIn(channel: string, userId: string): Promise<boolean> {
    if (channel.startsWith('D')) {
      return true
    }
    try {
      let cursor: string | undefined
      do {
        const answer = await this.call('conversations.members', { channel, limit: 1_000, cursor })
        if (Array.isArray(answer.members) && answer.members.includes(userId)) {
          return true
        }
        cursor = answer.response_metadata?.next_cursor || undefined
      } while (cursor)
      return false
    } catch (error) {
      // Without the permission to look, there is nothing to hold against them.
      if (error instanceof SlackError && error.code === 'missing_scope') {
        return true
      }
      throw error
    }
  }

  // --- To Slack ---

  /** Brings Slack in line with the database: replies, questions, reactions, "Working on it". */
  private async show(): Promise<void> {
    const { botId } = this.options
    const { app } = this
    if (!app) {
      return
    }
    for (let reply; (reply = this.slack.nextReply(botId)); ) {
      if (!hears(app, reply.channel)) {
        this.slack.replyDone(reply.id, false)
        continue
      }
      const text = replyText(reply)
      const parts = text === null ? [] : splitPosts(withoutBroadcasts(text))
      let posted = true
      for (const [index, part] of parts.entries()) {
        posted = (await this.postOnce(`reply:${reply.id}:${index}`, reply, part)) !== null
        if (!posted) {
          break
        }
      }
      this.slack.replyDone(reply.id, posted)
    }
    for (const prompt of this.slack.untoldPrompts(botId).filter((each) => hears(app, each.channel))) {
      await this.postOnce(prompt.key, prompt, QUESTION)
    }
    for (const { id, channel, ts, shown, wanted } of this.slack.staleReactions(botId)) {
      if (shown) {
        await this.react('reactions.remove', channel, ts, shown)
        this.slack.reactionShown(id, '')
      }
      if (wanted) {
        await this.react('reactions.add', channel, ts, wanted)
        this.slack.reactionShown(id, wanted)
      }
    }
    for (const status of this.slack.staleStatuses(botId, this.now())) {
      if (status.wanted && !hears(app, status.channel)) {
        continue
      }
      if (status.wanted) {
        this.slack.statusShown(status.externalId, true)
        await this.postOnce(status.key, status, WORKING)
      } else {
        await this.takeDown(status.key, status)
        this.slack.statusShown(status.externalId, false)
      }
    }
  }

  private async react(method: string, channel: string, timestamp: string, name: string): Promise<void> {
    try {
      await this.call(method, { channel, timestamp, name: EMOJI[name] })
    } catch (error) {
      // Already there, already gone, or the message is: nothing left to do.
      if (!(error instanceof SlackError) || error.unsure || error.badToken) {
        throw error
      }
      if (!['already_reacted', 'no_reaction', 'message_not_found'].includes(error.code)) {
        this.options.log('slack-error', { bot: this.options.botId, method, code: error.code })
      }
    }
  }

  /**
   * Posts a message once, however often it is called for one key. Slack has no way to repeat a post
   * safely, so one whose answer was lost is looked for in its thread first. Returns its ts, or null when
   * it can't be posted.
   */
  private async postOnce(key: string, thread: Thread, text: string): Promise<string | null> {
    const { log, botId: bot, paceMs = 1_000 } = this.options
    const { externalId, channel, threadTs } = thread
    const before = this.slack.post(key)
    if (before) {
      const ts = before.ts ?? (await this.findLost(key, thread, before.started_at))
      if (ts !== null) {
        return ts || null
      }
    }
    this.slack.postStarted(key, externalId, this.now())
    let answer: SlackAnswer
    try {
      answer = await this.call('chat.postMessage', {
        channel,
        thread_ts: threadTs ?? undefined,
        markdown_text: text,
        link_names: false,
        // Slack fetching a link would tell its site what the bot wrote.
        unfurl_links: false,
        unfurl_media: false
      })
    } catch (error) {
      if (!(error instanceof SlackError) || error.unsure) {
        throw error
      }
      if (error.badToken) {
        this.slack.postNeverLanded(key)
        throw error
      }
      log('slack-error', { bot, method: error.method, code: error.code })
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
   * Finds a post whose answer was lost: the bot's one message there that isn't on record. Null when it
   * never landed; '' when that can't be told, and then it isn't posted again.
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
      const { messages } = threadTs
        ? await this.call('conversations.replies', { channel, ts: threadTs, oldest, limit: 200 })
        : await this.call('conversations.history', { channel, oldest, limit: 200 })
      const found = (Array.isArray(messages) ? messages : []).find(
        ({ user, ts }: SlackAnswer) =>
          user === this.app?.botUserId && ts > oldest && !this.slack.isOurPost(externalId, ts)
      )
      if (!found) {
        return null
      }
      this.slack.postLanded(key, externalId, found.ts, [], this.now())
      return found.ts
    } catch (error) {
      if (!(error instanceof SlackError) || error.unsure || error.badToken) {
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
      if (!(error instanceof SlackError) || error.unsure || error.badToken) {
        throw error
      }
      if (error.code !== 'message_not_found') {
        this.options.log('slack-error', {
          bot: this.options.botId,
          method: error.method,
          code: error.code
        })
      }
    }
  }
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

const clean = (name: string): string => name.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim()
