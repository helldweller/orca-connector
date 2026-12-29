// What the Slack side keeps: each bot's app, the messages Slack sent, and what is still to be shown there.
import type { Prompt } from '../host/events.js'
import { CONNECTOR_LIMITS } from '../contract/connector-limits.js'
import { COMPUTER_GONE_MS, mayAsk, Refused, STOPPING, TURN, type SlackApp, type SlackSource, type Store } from './store.js'

export type InboxMessage = {
  receivedAt: number
  channel: string
  ts: string
  threadTs: string | null
  userId: string
  /** Null from someone who may not ask. */
  text: string | null
  mentioned: boolean
  kind: SlackSource['place']
}
export type WaitingReply = {
  id: number
  /** `answer:` for the answer to a request, `reply:` for what the agent posts itself meanwhile. */
  key: string
  turnId: number | null
  externalId: string
  channel: string
  threadTs: string | null
  outcome: string
  text: string | null
  detail: string | null
}
/** A button the owner pressed. `value`: what the button carries for its option, or the turn to stop. */
export type Press = {
  channel: string
  messageTs: string
  actionTs: string
  userId: string
  threadTs: string | null
  action: 'answer' | 'stop'
  value: string
}
export type WaitingPress = Press & { receivedAt: number }
/** A question and all that decides what its card says. */
export type PromptRow = Thread & {
  id: number
  key: string
  body: string
  open: number
  closed: 'answered' | 'elsewhere' | 'gone' | 'lost' | null
  answeredWith: string | null
  shown: string | null
  /** Whether the agent may wait for it still: Orca forgot it, and what the thread asked for isn't over. */
  lost: number
  /** Whether "Working on it" has its Stop button in Slack now. */
  stop: number
  /** Of the last answer given from here. */
  answer: { optionId: string; by: string; under: number; unsure: number } | null
}
export type Thread = { externalId: string; channel: string; threadTs: string | null }
export type Status = Thread & {
  wanted: number
  shown: number
  says: 'working' | 'stopping'
  turn: string | null
  key: string
}
export type Reaction = { id: string; channel: string; ts: string; shown: string; wanted: string }

const THREAD = 'c.external_id AS externalId, c.channel, c.thread_ts AS threadTs'
// Of the message that shows question `p`.
const PROMPT_KEY = `'prompt:' || p.id`
// A request still going on: taken by its computer, not yet over.
const RUNNING = `d.slack_ts IS NOT NULL AND d.ended IS NULL AND d.state IN ('received', 'done')`
// Orca reports the end of every request; one that went quiet with no turn running was lost there.
const LOST_AFTER_MS = 15 * 60_000
// Longer than a missed message may still be asked, so one that was handled is never read as a new one.
const HANDLED_KNOWN_MS = 2 * 24 * 60 * 60_000
// How long the agent can change or delete what it posted; a row is an id and a time.
const OWN_POSTS_KNOWN_MS = 90 * 24 * 60 * 60_000

/** One per conversation: a thread in a channel, or a person's direct messages. */
export const conversationId = (
  { teamId, botUserId }: SlackApp,
  channel: string,
  thread: string | null
): string => `${teamId}:${channel}:${thread ?? channel}:${botUserId}`

export class SlackStore {
  constructor(private readonly store: Store) {}

  // --- A bot's app ---

  botName(botId: string): string | undefined {
    return this.store.get<{ name: string }>('SELECT name FROM slack_bot_names WHERE bot_id = ?', botId)?.name
  }

  setBotName(botId: string, name: string): void {
    this.store.run(`INSERT INTO slack_bot_names (bot_id, name) VALUES (?, ?)
      ON CONFLICT (bot_id) DO UPDATE SET name = excluded.name`, botId, name)
  }

  iconVersion(appId: string): string | undefined {
    return this.store.get<{ version: string }>('SELECT version FROM slack_app_icons WHERE app_id = ?', appId)?.version
  }

  setIconVersion(appId: string, version: string): void {
    this.store.run(`INSERT INTO slack_app_icons (app_id, version) VALUES (?, ?)
      ON CONFLICT (app_id) DO UPDATE SET version = excluded.version`, appId, version)
  }

  /** The descriptions this server may have left an app with: two while Slack's answer to the last is unknown. */
  descriptions(appId: string): string[] {
    const row = this.store.get<{ texts: string }>('SELECT texts FROM slack_app_descriptions WHERE app_id = ?', appId)
    return row ? (JSON.parse(row.texts) as string[]) : []
  }

  /** Of an app that is still a bot's. */
  setDescriptions(appId: string, texts: string[]): void {
    this.store.run(`INSERT INTO slack_app_descriptions (app_id, texts)
      SELECT ?1, ?2 WHERE EXISTS (SELECT 1 FROM bots WHERE slack ->> 'appId' = ?1)
      ON CONFLICT (app_id) DO UPDATE SET texts = excluded.texts`, appId, JSON.stringify(texts))
  }

  /** Gives a bot its Slack app. A new one waits for Connect Slack in Orca, which keeps the app's id. */
  setApp(botId: string, app: SlackApp): void {
    this.store.tx(() => {
      const bot = this.store.bot(botId)
      if (!bot) {
        throw new Refused(`no bot ${botId}; add it with: bot add`)
      }
      const taken = this.store.get<{ id: string }>(
        `SELECT id FROM bots WHERE id <> ? AND slack ->> 'appId' = ?`,
        botId,
        app.appId
      )
      if (taken) {
        throw new Refused(`that Slack app already belongs to ${taken.id}; each bot needs its own`)
      }
      if (bot.slack?.appId !== app.appId || bot.slack.teamId !== app.teamId) {
        this.leaveSlack(botId)
        this.store.run('UPDATE bots SET owner_team = ? WHERE id = ?', app.teamId, botId)
      }
      this.store.run('UPDATE bots SET slack = ? WHERE id = ?', JSON.stringify(app), botId)
      this.takeBackOutside(botId, app)
    })
  }

  /** Changes who may ask and where, at once. */
  setLimits(botId: string, limits: Pick<SlackApp, 'onlyOwner' | 'channels'>): void {
    this.store.tx(() => {
      const app = this.store.bot(botId)?.slack
      if (!app) {
        throw new Refused(`${botId} has no Slack app`)
      }
      this.setApp(botId, { ...app, ...limits })
    })
  }

  /** Gives a bot the app its owner installed from Orca. Nothing is left to do there, so it works at once. */
  install(computerId: number, botId: string, owner: string, app: SlackApp): void {
    this.store.tx(() => {
      this.store.run('UPDATE bots SET owner = ? WHERE id = ? AND computer_id = ?', owner, botId, computerId)
      this.setApp(botId, app)
      this.store.setConnected(computerId, botId, true)
    })
  }

  /** `noTest`: nor is it in the test workspace after that, so Orca can connect it anew. */
  removeApp(botId: string, noTest = false): void {
    this.store.tx(() => {
      this.leaveSlack(botId)
      this.store.run('UPDATE bots SET slack = NULL, no_test = no_test OR ? WHERE id = ?', Number(noTest), botId)
    })
  }

  /** Another app can't go on with this one's threads, so nothing of them is left to do. */
  private leaveSlack(botId: string): void {
    const { store } = this
    store.takeBack(botId)
    store.run('UPDATE bots SET connected = 0 WHERE id = ?', botId)
    const theirs = 'external_id IN (SELECT external_id FROM conversations WHERE bot_id = ?)'
    store.run(`UPDATE replies SET posted = 2 WHERE posted = 0 AND ${theirs}`, botId)
    store.run(`UPDATE deliveries SET slack_ts = NULL WHERE slack_ts IS NOT NULL AND ${theirs}`, botId)
    store.run('UPDATE conversations SET channel = NULL, status_on = 0 WHERE bot_id = ?', botId)
    store.run(`UPDATE slack_posts SET ts = '' WHERE key LIKE 'post:%' AND ${theirs}`, botId)
    store.run('UPDATE slack_inbox SET handled = 1, text = NULL WHERE bot_id = ? AND handled = 0', botId)
    store.run('UPDATE slack_presses SET handled = 1 WHERE bot_id = ? AND handled = 0', botId)
  }

  /** Narrower limits also hold for what is already waiting. */
  private takeBackOutside(botId: string, { channels }: SlackApp): void {
    this.store.blockLostAccess(botId)
    if (channels.length) {
      this.store.run(
        `UPDATE deliveries SET state = 'blocked', ended = 'blocked'
         WHERE state IN ('queued', 'leased') AND external_id IN (
           SELECT external_id FROM conversations WHERE bot_id = ? AND channel IS NOT NULL
             AND iif(channel LIKE 'D%', 'dm', channel) NOT IN (SELECT value FROM json_each(?)))`,
        botId,
        JSON.stringify(channels)
      )
    }
  }

  // --- From Slack ---

  /** Whether the bot already took part in a thread, or was about to, when message `ts` came. What was said
   *  there before it was called isn't for it, however late that is read. */
  takesPart(botId: string, app: SlackApp, channel: string, thread: string, ts: string): boolean {
    return (
      this.store.get(
        `SELECT 1 FROM conversations WHERE external_id = ?1 AND bot_id = ?2 AND ?5 > ifnull(
           (SELECT min(slack_ts) FROM deliveries WHERE external_id = ?1), '')
         UNION ALL
         SELECT 1 FROM slack_inbox INDEXED BY slack_inbox_waiting WHERE bot_id = ?2 AND handled = 0 AND text IS NOT NULL
           AND channel = ?3 AND coalesce(thread_ts, ts) = ?4 AND ts < ?5`,
        conversationId(app, channel, thread),
        botId,
        channel,
        thread,
        ts
      ) !== undefined
    )
  }

  /** Notes that nothing up to then was missed in Slack. Never goes back. */
  readUpTo(botId: string, ts: string): void {
    this.store.run(
      `UPDATE bots SET slack_read_to = ?1 WHERE id = ?2 AND ifnull(slack_read_to, '') < ?1`,
      ts,
      botId
    )
  }

  /** Where the bot has talked: its threads, and direct messages, those of late first. */
  talks(botId: string): { channel: string; threadTs: string | null; activeAt: number }[] {
    return this.store.all(
      `SELECT channel, thread_ts AS threadTs, active_at AS activeAt FROM conversations
       WHERE bot_id = ? AND channel IS NOT NULL ORDER BY active_at DESC`,
      botId
    )
  }

  /** Keeps a message for handling; false when Slack sent it before, as itself or as a mention. `called`: the
   *  bot was in its thread by then, so that one dismissed before that was known is kept after all. */
  receive(botId: string, message: Omit<InboxMessage, 'receivedAt'>, now: number, called = false): boolean {
    const { channel, ts, threadTs, userId, text, mentioned, kind } = message
    return (
      this.store.run(
        `INSERT INTO slack_inbox
           (bot_id, channel, ts, thread_ts, user_id, text, mentioned, kind, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT DO UPDATE SET user_id = excluded.user_id, text = excluded.text, handled = 0,
           mentioned = excluded.mentioned, kind = excluded.kind, created_at = excluded.created_at
           WHERE ? AND slack_inbox.kind = '' AND slack_inbox.thread_ts IS NOT NULL`,
        botId,
        channel,
        ts,
        threadTs,
        userId,
        text,
        Number(mentioned),
        kind,
        now,
        Number(called)
      ) > 0
    )
  }

  /** Whether a message was kept before, handled or not. */
  knows(botId: string, channel: string, ts: string): boolean {
    return (
      this.store.get('SELECT 1 FROM slack_inbox WHERE bot_id = ? AND channel = ? AND ts = ?', botId, channel, ts) !==
      undefined
    )
  }

  /** Remembers a message that isn't for the bot, by its time alone. `thread`: the one it would be for the bot
   *  in, had the bot been called there before. */
  dismiss(botId: string, channel: string, ts: string, thread: string | null, now: number): void {
    this.store.run(
      `INSERT INTO slack_inbox (bot_id, channel, ts, thread_ts, user_id, mentioned, kind, handled, created_at)
       VALUES (?, ?, ?, ?, '', 0, '', 1, ?) ON CONFLICT DO NOTHING`,
      botId,
      channel,
      ts,
      thread,
      now
    )
  }

  /** The first of each conversation, so that none keeps the others out. By when they were written: one that
   *  was missed may be read after a later one came. */
  waitingMessages(botId: string): InboxMessage[] {
    return this.store
      .all(
        `SELECT * FROM (SELECT *, row_number() OVER (
             PARTITION BY channel, coalesce(thread_ts, iif(channel LIKE 'D%', '', ts)) ORDER BY ts) AS place
           FROM slack_inbox INDEXED BY slack_inbox_waiting WHERE bot_id = ? AND handled = 0)
         WHERE place = 1 ORDER BY ts LIMIT 200`,
        botId
      )
      .map((row) => ({
        receivedAt: Number(row.created_at),
        channel: String(row.channel),
        ts: String(row.ts),
        threadTs: row.thread_ts as string | null,
        userId: String(row.user_id),
        text: row.text as string | null,
        mentioned: row.mentioned === 1,
        kind: row.kind as SlackSource['place']
      }))
  }

  /** Marks a message handled together with what `run` does for it, so it is never done twice. */
  handle<T>(botId: string, { channel, ts }: InboxMessage, run: () => T): T {
    return this.store.tx(() => {
      this.store.run(
        'UPDATE slack_inbox SET handled = 1, text = NULL WHERE bot_id = ? AND channel = ? AND ts = ?',
        botId,
        channel,
        ts
      )
      return run()
    })
  }

  /** What the chat has seen of a thread: up to when, null for a chat yet to start, and which of its messages were requests. */
  seenInThread(botId: string, app: SlackApp, channel: string, thread: string) {
    const externalId = conversationId(app, channel, thread)
    const chat = this.store.get<{ last_ts: string | null }>(
      `SELECT last_ts FROM conversations c WHERE external_id = ? AND (has_chat = 1 OR EXISTS (
         SELECT 1 FROM deliveries d WHERE d.external_id = c.external_id AND d.kind = 'start'
           AND d.state IN ('queued', 'leased', 'received')))`,
      externalId
    )
    const asked = this.store.all<{ ts: string }>(
      `SELECT slack_ts AS ts FROM deliveries WHERE external_id = ? AND slack_ts IS NOT NULL
       UNION SELECT ts FROM slack_inbox WHERE bot_id = ? AND channel = ? AND thread_ts = ? AND handled = 0
         AND text IS NOT NULL`,
      externalId,
      botId,
      channel,
      thread
    )
    const notices = this.store.all<{ ts: string }>(
      `SELECT ts FROM slack_posts WHERE external_id = ? AND ts IS NOT NULL AND key NOT LIKE 'reply:%'`,
      externalId
    )
    return {
      since: chat?.last_ts ?? null,
      asked: new Set(asked.map(({ ts }) => ts)),
      notices: new Set(notices.map(({ ts }) => ts))
    }
  }

  // --- To Slack ---

  waitingReplies(botId: string): WaitingReply[] {
    return this.store.all(
      `SELECT r.id, r.key, r.turn_id AS turnId, ${THREAD}, r.outcome, r.text, r.detail FROM replies r
       JOIN conversations c ON c.external_id = r.external_id
       WHERE r.posted = 0 AND c.bot_id = ? ORDER BY r.id LIMIT 50`,
      botId
    )
  }

  /** How much was posted before a reply: by the agent itself in the same turn, and of any kind lately. */
  postedBefore({ id, externalId, turnId }: WaitingReply, since: number) {
    // A post's key is reply:<reply id>:<part>.
    const posts = `FROM slack_posts s JOIN replies r ON r.id = CAST(substr(s.key, 7) AS INTEGER)
      WHERE s.external_id = ?1 AND s.key LIKE 'reply:%' AND r.id <> ?2`
    return this.store.get<{ inTurn: number; lately: number }>(
      `SELECT (SELECT count(*) ${posts} AND r.key LIKE 'reply:%' AND r.turn_id IS ?3) AS inTurn,
         (SELECT count(*) ${posts} AND s.started_at > ?4) AS lately`,
      externalId,
      id,
      turnId,
      since
    )!
  }

  /** Whose direct messages a channel is. */
  lastAsker(botId: string, channel: string): string | null {
    return (
      this.store.get<{ person: string }>(
        `SELECT person FROM conversations WHERE bot_id = ? AND channel = ? AND person IS NOT NULL
         ORDER BY active_at DESC LIMIT 1`,
        botId,
        channel
      )?.person ?? null
    )
  }

  /** The direct messages a person has with a bot, once they wrote to it. */
  directWith(botId: string, person: string): string | null {
    return (
      this.store.get<{ channel: string }>(
        `SELECT channel FROM conversations WHERE bot_id = ? AND person = ? AND channel IS NOT NULL
         ORDER BY active_at DESC LIMIT 1`,
        botId,
        person
      )?.channel ?? null
    )
  }

  /** The Slack channel of one of a bot's conversations that has a chat in Orca, or is just getting one. */
  channelOf(botId: string, externalId: string): string | null {
    return (
      this.store.get<{ channel: string | null }>(
        `SELECT channel FROM conversations c WHERE bot_id = ? AND external_id = ? AND (has_chat = 1 OR EXISTS (
           SELECT 1 FROM deliveries d WHERE d.external_id = c.external_id AND d.kind = 'start'
             AND d.state IN ('leased', 'received')))`,
        botId,
        externalId
      )?.channel ?? null
    )
  }

  // --- What the agent posts by `orca slack post` ---

  /** Its posts in one channel, as a conversation that takes no part in anything else: it has no channel, so no
   *  one is heard in a thread for the bot having posted there. */
  postsIn(botId: string, channel: string): string {
    const id = `post:${botId}:${channel}`
    this.store.run('INSERT INTO conversations (external_id, bot_id) VALUES (?, ?) ON CONFLICT DO NOTHING', id, botId)
    return id
  }

  postedSince(botId: string, channel: string, since: number): number {
    return this.store.get<{ count: number }>(
      'SELECT count(*) AS count FROM slack_posts WHERE external_id = ? AND started_at > ?',
      `post:${botId}:${channel}`,
      since
    )!.count
  }

  /** The messages Slack made of the agent's own post at `ts`, that one first; none when it is anything else. */
  ownPost(botId: string, channel: string, ts: string): { key: string; ts: string }[] {
    return this.store.all(
      `SELECT s.key, s.ts FROM slack_posts p JOIN slack_posts s ON s.external_id = p.external_id
         AND (s.key = p.key OR s.part_of = p.key) AND s.ts <> ''
       WHERE p.external_id = ? AND p.ts = ? ORDER BY s.part_of IS NOT NULL, s.ts`,
      `post:${botId}:${channel}`,
      ts
    )
  }

  replyDone(id: number, posted: boolean): void {
    this.store.run('UPDATE replies SET posted = ? WHERE id = ?', posted ? 1 : 2, id)
  }

  /** Questions whose card may have to change: open ones, and closed ones that still look open. */
  livePrompts(botId: string, now: number): PromptRow[] {
    // An answer is sure not to have arrived when Orca says so, or was never handed it. One that Orca took
    // and is silent about is unclear once its time is well over.
    return this.store
      .all<Omit<PromptRow, 'answer'> & { optionId: string | null; by: string; under: number; unsure: number }>(
        `SELECT ${THREAD}, p.id, ${PROMPT_KEY} AS key, p.body, p.open, p.closed,
           p.answered_with AS answeredWith, p.shown,
           p.closed IS 'lost' AND EXISTS (SELECT 1 FROM deliveries r WHERE r.external_id = c.external_id
             AND r.slack_ts IS NOT NULL AND r.state = 'done' AND coalesce(r.ended, 'lost') = 'lost') AS lost,
           c.status_on = 1 AND c.status_shown LIKE 'working:_%' AS stop,
           d.body ->> 'optionId' AS optionId, d.author AS by,
           d.state IN ('queued', 'leased', 'received') AS under,
           CASE WHEN d.state = 'done' THEN d.result ->> 'outcome' = 'unknown'
             WHEN p.open = 1 AND d.state IN ('queued', 'leased', 'received') THEN d.expires_at + ? < ?
             ELSE d.leased_until IS NOT NULL END AS unsure
         FROM prompts p JOIN conversations c ON c.external_id = p.external_id
           LEFT JOIN deliveries d ON d.id = (SELECT x.id FROM deliveries x WHERE x.prompt = p.id
             ORDER BY x.result ->> 'outcome' IS 'accepted' DESC, x.rowid DESC LIMIT 1)
         WHERE c.bot_id = ? AND c.channel IS NOT NULL AND (p.open = 1 OR (p.shown IS NOT 'final'
           AND EXISTS (SELECT 1 FROM slack_posts s WHERE s.key = ${PROMPT_KEY})))
         ORDER BY p.id`,
        CONNECTOR_LIMITS.leasedExpiryGraceMs,
        now,
        botId
      )
      .map(({ optionId, by, under, unsure, ...prompt }) => ({
        ...prompt,
        answer: optionId === null ? null : { optionId, by, under, unsure }
      }))
  }

  /** Not noted when the question was closed or answered while Slack took the card: it is due again then. */
  promptShown({ id, closed }: PromptRow, shown: string): void {
    this.store.run('UPDATE prompts SET shown = ? WHERE id = ? AND closed IS ?', shown, id, closed)
  }

  // --- Buttons ---

  /** Keeps a press for handling; false when Slack sent it before. */
  receivePress(botId: string, press: Press, now: number): boolean {
    const { channel, messageTs, actionTs, userId, threadTs, action, value } = press
    return (
      this.store.run(
        `INSERT INTO slack_presses (bot_id, channel, message_ts, action_ts, user_id, thread_ts, action,
           value, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
        botId,
        channel,
        messageTs,
        actionTs,
        userId,
        threadTs,
        action,
        value,
        now
      ) > 0
    )
  }

  /** Stops first: one of an answer may have to wait until Slack says where its card is. */
  waitingPresses(botId: string): WaitingPress[] {
    return this.store.all(
      `SELECT channel, message_ts AS messageTs, action_ts AS actionTs, user_id AS userId,
         thread_ts AS threadTs, action, value, created_at AS receivedAt
       FROM slack_presses WHERE bot_id = ? AND handled = 0
       ORDER BY action = 'stop' DESC, created_at, action_ts LIMIT 50`,
      botId
    )
  }

  /** Marks a press handled together with what `run` does for it, so it never acts twice. False when it was
   *  handled before, as all are when the bot loses its app. */
  handlePress(botId: string, press: Press, run: () => void): boolean {
    return this.store.tx(() => {
      const waited = this.store.run(
        `UPDATE slack_presses SET handled = 1 WHERE bot_id = ? AND channel = ? AND message_ts = ?
           AND action_ts = ? AND user_id = ? AND handled = 0`,
        botId,
        press.channel,
        press.messageTs,
        press.actionTs,
        press.userId
      )
      if (waited) {
        run()
      }
      return waited > 0
    })
  }

  /** Whether a message isn't on record, while one posted there may or may not have landed. */
  mayBeUnconfirmed(botId: string, channel: string, ts: string): boolean {
    const posts = `FROM slack_posts s JOIN conversations c ON c.external_id = s.external_id
      WHERE c.bot_id = ?1 AND c.channel = ?2`
    return (
      this.store.get(
        `SELECT 1 WHERE EXISTS (SELECT 1 ${posts} AND s.ts IS NULL) AND NOT EXISTS (SELECT 1 ${posts} AND s.ts = ?3)`,
        botId,
        channel,
        ts
      ) !== undefined
    )
  }

  /** The open question a message of the bot's shows. */
  promptAt(botId: string, channel: string, ts: string): { externalId: string; prompt: Prompt } | undefined {
    const row = this.store.get<{ externalId: string; body: string }>(
      `SELECT c.external_id AS externalId, p.body FROM slack_posts s
       JOIN conversations c ON c.external_id = s.external_id
       JOIN prompts p ON p.external_id = c.external_id AND s.key = ${PROMPT_KEY}
       WHERE s.ts = ? AND c.channel = ? AND c.bot_id = ? AND p.open = 1`,
      ts,
      channel,
      botId
    )
    return row && { externalId: row.externalId, prompt: JSON.parse(row.body) as Prompt }
  }

  /** The conversation whose "Working on it" a message is, while it is the one shown. */
  statusAt(botId: string, channel: string, ts: string): string | null {
    return (
      this.store.get<{ externalId: string }>(
        `SELECT c.external_id AS externalId FROM slack_posts s
         JOIN conversations c ON c.external_id = s.external_id
           AND s.key = 'status:' || c.external_id || ':' || c.status_no
         WHERE s.ts = ? AND c.channel = ? AND c.bot_id = ? AND c.status_on = 1`,
        ts,
        channel,
        botId
      )?.externalId ?? null
    )
  }

  /** Messages whose reaction doesn't say how their request stands: eyes while it goes on, done after. */
  staleReactions(botId: string): Reaction[] {
    return this.store.all(
      `SELECT * FROM (
         SELECT d.id, c.channel, d.slack_ts AS ts, d.reaction AS shown,
           CASE WHEN d.ended IS NULL THEN 'eyes' WHEN d.ended = 'answered' THEN 'done' ELSE '' END
             AS wanted
         FROM deliveries d JOIN conversations c ON c.external_id = d.external_id
         WHERE c.bot_id = ? AND d.slack_ts IS NOT NULL)
       WHERE shown <> wanted LIMIT 50`,
      botId
    )
  }

  reactionShown(id: string, shown: string): void {
    this.store.run('UPDATE deliveries SET reaction = ? WHERE id = ?', shown, id)
  }

  /** Conversations whose "Working on it" message should appear, change, or go. It has a Stop button only
   *  for a turn that is known, so it changes with the turn. */
  staleStatuses(botId: string, now: number): Status[] {
    return this.store
      .all<Omit<Status, 'key'> & { no: number }>(
        `SELECT * FROM (
           SELECT ${THREAD}, c.status_on AS shown, c.status_no AS no, c.status_shown AS said,
             ${TURN} AS turn, iif(${STOPPING}, 'stopping', 'working') AS says,
             b.connected = 1 AND k.seen_at > ? AND EXISTS (
               SELECT 1 FROM deliveries d WHERE d.external_id = c.external_id AND ${RUNNING}) AS wanted
           FROM conversations c JOIN bots b ON b.id = c.bot_id JOIN computers k ON k.id = b.computer_id
           WHERE c.bot_id = ? AND c.channel IS NOT NULL)
         WHERE shown <> wanted OR (shown = 1 AND said <> says || ':' || ifnull(turn, ''))`,
        now - COMPUTER_GONE_MS,
        botId
      )
      .map(({ no, ...status }) => ({
        ...status,
        key: `status:${status.externalId}:${status.wanted && !status.shown ? no + 1 : no}`
      }))
  }

  /** Noted once Slack has it. */
  statusSays({ externalId, says, turn }: Status): void {
    this.store.run(
      'UPDATE conversations SET status_shown = ? WHERE external_id = ?',
      `${says}:${turn ?? ''}`,
      externalId
    )
  }

  /** Noted before the message is posted, so one that did get posted is always taken down again. */
  statusShown(externalId: string, shown: boolean): void {
    this.store.run(
      `UPDATE conversations SET status_on = ?1, status_no = status_no + ?1, status_shown = ''
       WHERE external_id = ?2`,
      Number(shown),
      externalId
    )
  }

  /** A post's record: undefined before the first try, ts null when a try may or may not have landed. */
  post(key: string): { ts: string | null; started_at: number; request: string | null } | undefined {
    return this.store.get('SELECT ts, started_at, request FROM slack_posts WHERE key = ?', key)
  }

  postStarted(key: string, externalId: string, now: number, request: string | null = null): void {
    this.store.run(
      `INSERT INTO slack_posts (key, external_id, started_at, request) VALUES (?, ?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET started_at = excluded.started_at`,
      key,
      externalId,
      now,
      request
    )
  }

  /** `others`: more messages Slack made of the same post. */
  postLanded(key: string, externalId: string, ts: string, others: string[], now: number): void {
    this.store.tx(() => {
      this.store.run('UPDATE slack_posts SET ts = ? WHERE key = ?', ts, key)
      for (const other of others.filter((each) => each !== ts)) {
        this.store.run(
          `INSERT INTO slack_posts (key, external_id, ts, started_at, part_of) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT DO NOTHING`,
          `${key}:${other}`,
          externalId,
          other,
          now,
          key
        )
      }
    })
  }

  /** Slack will never take it: kept as posted nowhere, so it isn't tried again. */
  postGivenUp(key: string): void {
    this.store.run(`UPDATE slack_posts SET ts = '' WHERE key = ?`, key)
  }

  postNeverLanded(key: string): void {
    this.store.run('DELETE FROM slack_posts WHERE key = ? AND ts IS NULL', key)
  }

  isOnRecord(externalId: string, ts: string): boolean {
    return (
      this.store.get('SELECT 1 FROM slack_posts WHERE external_id = ? AND ts = ?', externalId, ts) !==
      undefined
    )
  }

  // --- On a timer ---

  /** Who is still waiting on the bot, and where they asked. */
  waitingAuthors(botId: string): { author: string; channel: string }[] {
    return this.store.all(
      `SELECT DISTINCT d.author, c.channel FROM deliveries d
       JOIN conversations c ON c.external_id = d.external_id
       WHERE c.bot_id = ? AND c.channel IS NOT NULL AND d.state IN ('queued', 'leased')`,
      botId
    )
  }

  mayAsk(botId: string, userId: string): boolean {
    const bot = this.store.bot(botId)
    return bot !== null && mayAsk(bot, userId)
  }

  /** Ends requests Orca lost without a word, so nothing is shown as working for ever. */
  endLost(now: number): void {
    this.store.run(
      `UPDATE deliveries AS d SET ended = 'lost' WHERE ${RUNNING} AND EXISTS (
         SELECT 1 FROM conversations c WHERE c.external_id = d.external_id
           AND c.turn_id IS NULL AND c.active_at < ?)`,
      now - LOST_AFTER_MS
    )
  }

  /**
   * Deletes everything older than `keepMs` that is over, or can only have been forgotten. While more
   * than `maxBytes` is in use, newer things that are over go too, oldest first. A conversation keeps its
   * row, which holds no words, so its thread still goes on. Returns how many deliveries and replies went.
   */
  clean(now: number, keepMs: number, maxBytes: number): number {
    const oldest = now - keepMs
    let gone = this.deleteOver(oldest, oldest)
    for (let older = keepMs / 2; this.store.size() > maxBytes && older > 60_000; older /= 2) {
      gone += this.deleteOver(now - older, oldest)
    }
    // What was handled is remembered a while, without its words: Slack may repeat it, or it is read again.
    this.store.run(
      'DELETE FROM slack_inbox WHERE handled = 1 AND created_at < ?',
      Math.min(oldest, now - HANDLED_KNOWN_MS)
    )
    this.store.run(
      `DELETE FROM slack_posts WHERE key LIKE 'post:%' AND started_at < ?`,
      now - OWN_POSTS_KNOWN_MS
    )
    this.store.run(
      'DELETE FROM slack_presses WHERE handled = 1 AND created_at < ?',
      now - 24 * 60 * 60_000
    )
    return gone
  }

  private deleteOver(before: number, oldest: number): number {
    const { store } = this
    return store.tx(() => {
      // A closed one stays until its buttons are gone from Slack, and a while longer, since late news of it
      // would ask it again.
      store.run(
        `DELETE FROM prompts AS p WHERE open = 0 AND NOT EXISTS (
           SELECT 1 FROM conversations c JOIN slack_posts s ON s.key = ${PROMPT_KEY}
           WHERE c.external_id = p.external_id AND c.channel IS NOT NULL
             AND s.started_at >= iif(p.shown = 'final', ?, ?))`,
        before,
        oldest
      )
      store.run(
        `DELETE FROM slack_posts WHERE started_at < ? AND key NOT LIKE 'post:%' AND key NOT IN (
           SELECT 'status:' || external_id || ':' || status_no FROM conversations WHERE status_on = 1
           UNION ALL SELECT ${PROMPT_KEY} FROM prompts p)`,
        before
      )
      return (
        store.run(
          'DELETE FROM replies WHERE created_at < ? OR (created_at < ? AND posted IS NOT 0)',
          oldest,
          before
        ) +
        store.run(
          `DELETE FROM deliveries WHERE state IN ('done', 'expired', 'blocked') AND (created_at < ?
             OR (created_at < ? AND (slack_ts IS NULL OR ended IS NOT NULL)))`,
          oldest,
          before
        )
      )
    })
  }
}
