// Computers, bots, conversations and their deliveries, and what Orca reports back. Every method that
// writes is one transaction, so a crash never leaves half a step behind.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { canAskBot } from '../contract/bot-askers.js'
import { CONNECTOR_LIMITS } from '../contract/connector-limits.js'
import {
  CHAT_GONE_REFUSAL,
  ConnectorDeliverySchema,
  type ConnectorAcksRequest,
  type ConnectorAsker,
  type ConnectorDelivery,
  type ConnectorDeliveryResult
} from '../contract/delivery-messages.js'
import type {
  ConnectorEvent,
  ConnectorPendingPrompt,
  ConnectorReplyRequest
} from '../contract/event-messages.js'
import type { ConnectorBot } from '../contract/hello-messages.js'
import { Database, type Row } from './database.js'


// Until there is a Slack to ask, a bot's workspace, app and user are made up from its id.
export const TEST_TEAM_ID = 'T0TEST'
const TEST_CHANNEL_ID = 'C0TEST'
const testId = (prefix: string, botId: string): string =>
  prefix + createHash('sha256').update(botId).digest('hex').slice(0, 10).toUpperCase()
export const testAppId = (botId: string): string => testId('A', botId)
export const testBotUserId = (botId: string): string => testId('U', botId)

// A computer polls at least once a minute; one quiet for longer isn't working on anything we know of.
export const COMPUTER_GONE_MS = 3 * 60_000
const MAX_MESSAGE_CHARS = 40_000
const NO_HASH = Buffer.alloc(32)
const sha256 = (text: string): Buffer => createHash('sha256').update(text).digest()

// One person's messages to a bot: this many may be waiting or have come in the last ten minutes.
const MAX_RECENT_REQUESTS = 30
const RECENT_MS = 10 * 60_000

export type RefusalCode =
  | 'not_allowed'
  | 'not_connected'
  | 'not_listed'
  | 'bad_length'
  | 'too_many'
  | 'owner_only'
  | 'closed'
  | 'not_running'
  | 'already'
  | 'late'
  | 'other'

/** A request the store turns down; `message` is for the person at the command line. */
export class Refused extends Error {
  constructor(
    message: string,
    readonly code: RefusalCode = 'other'
  ) {
    super(message)
  }
}

/** A bot's own Slack app, and where and for whom it works there. */
export type SlackApp = {
  teamId: string
  teamName: string
  appId: string
  botUserId: string
  /** Only the owner may ask, whoever Orca lists. */
  onlyOwner: boolean
  /** The only channels it hears; `dm` stands for direct messages. Empty: anywhere it is a member. */
  channels: string[]
}

/** A Slack message as a request; without one, a request comes from the test commands. */
export type SlackSource = {
  externalId: string
  channel: string
  threadTs: string | null
  ts: string
  place: ConnectorAsker['place']['kind']
  name: string | undefined
  mentioned: boolean
  /** A mention with no words: `text` is the contract's stand-in. */
  bare: boolean
  context: ConnectorAsker['context']
}

export type Bot = {
  id: string
  /** Empty until someone first connects a bot that only Orca knows. */
  owner: string
  members: string[]
  agent: string | null
  connected: boolean
  slack: SlackApp | null
  /** Without a Slack app it is in no workspace at all, rather than in the test one. */
  noTest: boolean
  /** Slack's time up to which nothing was missed there; null before the first connection. */
  readTo: string | null
}

/** A snapshot's conversation; `prompt` is undefined when it was unreadable, so nothing is concluded. */
export type SnapshotConversation = {
  externalId: string
  paneKey: string
  working: boolean
  turnId?: number | undefined
  prompt: ConnectorPendingPrompt | null | undefined
}
export type ReadEvent =
  | Exclude<ConnectorEvent, { kind: 'snapshot' }>
  | { kind: 'snapshot'; conversations: SnapshotConversation[] }

type Conversation = {
  external_id: string
  bot_id: string
  has_chat: number
  pane_key: string | null
  turn_id: number | null
  channel: string | null
}
type Delivery = {
  id: string
  external_id: string
  body: string
  author: string
  state: string
  slack_ts: string | null
  prompt: number | null
}

export class Store extends Database {
  // --- Setup, from the command line ---

  issueToken(computer: string): string {
    return this.tx(() => {
      this.run('INSERT INTO computers (name) VALUES (?) ON CONFLICT DO NOTHING', computer)
      const row = this.get<{ id: number; token_hash: Uint8Array | null }>(
        'SELECT id, token_hash FROM computers WHERE name = ?',
        computer
      )!
      if (this.get(`SELECT 1 FROM github_computers gc JOIN github_members gm ON gm.id = gc.github_id
        WHERE gc.computer_id = ? AND gm.suspended = 1`, row.id)) {
        throw new Refused('This computer belongs to a suspended GitHub account')
      }
      if (row.token_hash) {
        throw new Refused(`${computer} already has a token; revoke it first`)
      }
      const token = `oc_${row.id}_${randomBytes(32).toString('base64url')}`
      this.run('UPDATE computers SET token_hash = ? WHERE id = ?', sha256(token), row.id)
      return token
    })
  }

  /** The new revision ends a poll the computer already holds. The bots stay as they are, and whichever
   *  computer uses the next token first takes the place of this one. */
  revokeToken(computer: string): void {
    this.tx(() => {
      const revoked = this.run(
        `UPDATE computers SET token_hash = NULL, hello_rev = hello_rev + 1
         WHERE name = ? AND token_hash IS NOT NULL`,
        computer
      )
      const suspended = this.run(`UPDATE github_computers SET suspended_hash = NULL
        WHERE computer_id = (SELECT id FROM computers WHERE name = ?) AND suspended_hash IS NOT NULL`, computer)
      if (!revoked && !suspended) {
        throw new Refused(`${computer} has no token`)
      }
    })
  }

  /** Adds a bot, or changes its owner or computer. Its owner may then connect it to any
   *  workspace; `test`: Orca offers the test workspace instead. A change takes back what is still waiting: it was
   *  asked with the old owner's say, and the old computer may already be running it. */
  addBot(botId: string, computer: string, owner: string, test = false): void {
    this.tx(() => {
      const row = this.get<{ id: number }>('SELECT id FROM computers WHERE name = ?', computer)
      if (!row) {
        throw new Refused(`no computer named ${computer}; issue it a token first`)
      }
      this.run(
        `UPDATE deliveries SET state = 'blocked', ended = 'blocked' WHERE state IN ('queued', 'leased')
           AND external_id IN (SELECT c.external_id FROM conversations c JOIN bots b ON b.id = c.bot_id
             WHERE b.id = ? AND (b.owner <> ? OR b.computer_id <> ?))`,
        botId,
        owner,
        row.id
      )
      // On another computer the bot waits for that one's hello and Connect Slack.
      this.run(
        `INSERT INTO bots (id, computer_id, owner, no_test) VALUES (?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET owner = excluded.owner, computer_id = excluded.computer_id,
           connected = connected AND computer_id = excluded.computer_id, owner_team = NULL,
           no_test = excluded.no_test,
           agent = iif(computer_id = excluded.computer_id, agent, NULL),
           members = iif(computer_id = excluded.computer_id, members, '[]')`,
        botId,
        row.id,
        owner,
        Number(!test)
      )
    })
  }

  /** Takes in a bot its computer listed, for Connect Slack in Orca. It is no one's until it is connected.
   *  False when it is another computer's. */
  takeIn(computerId: number, bot: Pick<ConnectorBot, 'id' | 'agent' | 'members'>): boolean {
    return this.tx(() => {
      this.run(
        `INSERT INTO bots (id, computer_id, owner, agent, members, no_test) VALUES (?, ?, '', ?, ?, 1)
         ON CONFLICT DO NOTHING`,
        bot.id,
        computerId,
        bot.agent,
        JSON.stringify(bot.members)
      )
      return this.botOf(computerId, bot.id) !== null
    })
  }

  /**
   * Whether this person of this workspace may connect the bot from Orca. A bot keeps its owner, also out of
   * Slack. One without an owner is for whoever owns another bot of its computer, and for anyone if none is
   * owned. With the computer's token alone no one gets past that; `addBot` lets them.
   */
  mayConnect(botId: string, teamId: string, userId: string): boolean {
    const owned = this.all(
      `SELECT o.owner = ?2 AND ifnull(o.owner_team, ?3) = ?3 AS same FROM bots b
         JOIN bots o ON iif(b.owner <> '', o.id = b.id, o.computer_id = b.computer_id)
       WHERE b.id = ?1 AND o.owner <> ''`,
      botId,
      userId,
      teamId
    )
    return !owned.length || owned.some(({ same }) => same === 1)
  }

  // --- Access ---

  /** The computer a token belongs to, or null. */
  authenticate(token: string): number | null {
    return this.credential(token)?.computer ?? null
  }

  credential(token: string): { computer: number; epoch: number } | null {
    const id = /^oc_(\d{1,15})_[\w-]{43}$/.exec(token)?.[1]
    const row = id ? this.get<{ token_hash: Uint8Array | null; epoch: number }>(
      `SELECT token_hash, coalesce(epoch, 0) AS epoch FROM computers
       LEFT JOIN computer_token_epochs ON computer_id = id WHERE id = ?`,
      Number(id)
    ) : undefined
    const hash = row?.token_hash ?? null
    const same = timingSafeEqual(sha256(token), hash ?? NO_HASH)
    return same && row && hash ? { computer: Number(id), epoch: row.epoch } : null
  }

  tokenEpoch(computer: number): number | undefined {
    return this.get<{ epoch: number }>(
      `SELECT coalesce(epoch, 0) AS epoch FROM computers LEFT JOIN computer_token_epochs ON computer_id = id
       WHERE id = ? AND token_hash IS NOT NULL`, computer
    )?.epoch
  }

  private readBot(row: Row | undefined): Bot | null {
    return row
      ? {
          id: String(row.id),
          owner: String(row.owner),
          members: JSON.parse(String(row.members)) as string[],
          agent: row.agent as string | null,
          connected: row.connected === 1,
          slack: row.slack ? (JSON.parse(String(row.slack)) as SlackApp) : null,
          noTest: row.no_test === 1,
          readTo: row.slack_read_to as string | null
        }
      : null
  }

  /** A bot, only for the computer that hosts it. */
  botOf(computerId: number, botId: string): Bot | null {
    return this.readBot(
      this.get('SELECT * FROM bots WHERE id = ? AND computer_id = ?', botId, computerId)
    )
  }

  bot(botId: string): Bot | null {
    return this.readBot(this.get('SELECT * FROM bots WHERE id = ?', botId))
  }

  /** Disconnecting takes back what is waiting, so nothing old wakes the bot once it is back; nor does
   *  what was said in Slack meanwhile. */
  setConnected(computerId: number, botId: string, connected: boolean): void {
    this.tx(() => {
      const changed = this.run(
        `UPDATE bots SET connected = ?, slack_read_to = iif(connected, slack_read_to, NULL)
         WHERE id = ? AND computer_id = ?`,
        Number(connected),
        botId,
        computerId
      )
      if (changed && !connected) {
        this.takeBack(botId)
      }
    })
  }

  /** Blocks a bot's waiting deliveries, or those of one author, or those they sent from one channel. */
  takeBack(botId: string, author?: string, channel?: string): number {
    return this.run(
      `UPDATE deliveries SET state = 'blocked', ended = 'blocked' WHERE state IN ('queued', 'leased')
         AND external_id IN (
           SELECT external_id FROM conversations WHERE bot_id = ?1 AND (?3 IS NULL OR channel = ?3))
         AND (?2 IS NULL OR author = ?2)`,
      botId,
      author ?? null,
      channel ?? null
    )
  }

  /** Answering and stopping are the owner's alone: an answer can let the agent run a command. */
  private admitOwner(botId: string, userId: string): void {
    const bot = this.bot(botId)
    if (bot?.owner !== userId) {
      throw new Refused(`only the owner of ${botId} may answer or stop it`, 'owner_only')
    }
    if (!bot.connected) {
      throw new Refused(`${botId} is not connected`, 'not_connected')
    }
  }

  /** The one check of who may wake a bot. Orca trusts it and asks no one again. */
  private admit(botId: string, userId: string): { bot: Bot; role: ConnectorAsker['role'] } {
    const bot = this.bot(botId)
    if (!bot) {
      throw new Refused(`no bot ${botId}`)
    }
    if (!mayAsk(bot, userId)) {
      throw new Refused(`${userId} may not ask ${botId}`, 'not_allowed')
    }
    return { bot, role: roleOf(bot, userId) }
  }

  /** What someone asked before losing access must not wake the bot after. */
  blockLostAccess(botId: string): void {
    const bot = this.bot(botId)
    if (bot) {
      this.run(
        `UPDATE deliveries SET state = 'blocked', ended = 'blocked' WHERE state IN ('queued', 'leased')
           AND external_id IN (SELECT external_id FROM conversations WHERE bot_id = ?)
           AND author NOT IN (SELECT value FROM json_each(?))`,
        botId,
        JSON.stringify([bot.owner, ...othersOf(bot)])
      )
    }
  }

  // --- Work for a bot ---

  /** Queues a person's message: a new conversation, or the next message of one. */
  ask(
    message: {
      botId: string
      userId: string
      text: string
      /** A test conversation to go on with. */
      conversation?: string | undefined
      slack?: SlackSource
    },
    now: number
  ): { conversation: string; deliveryId: string } {
    return this.tx(() => {
      const { botId, userId, text, slack } = message
      const { bot, role } = this.admit(botId, userId)
      if (!bot.connected) {
        throw new Refused(
          `${botId} is not connected yet: finish Connect Slack for it in Orca`,
          'not_connected'
        )
      }
      if (!bot.agent) {
        throw new Refused(`${botId} is not in its computer's last hello`, 'not_listed')
      }
      if (!text.trim() || text.length > MAX_MESSAGE_CHARS) {
        throw new Refused(`a message is 1 to ${MAX_MESSAGE_CHARS} characters`, 'bad_length')
      }
      const { recent } = this.get<{ recent: number }>(
        `SELECT count(*) AS recent FROM deliveries d JOIN conversations c ON c.external_id = d.external_id
         WHERE c.bot_id = ? AND d.author = ? AND d.kind IN ('start', 'send') AND (d.created_at > ? OR d.state IN ('queued', 'leased'))`,
        botId,
        userId,
        now - RECENT_MS
      )!
      if (recent >= MAX_RECENT_REQUESTS) {
        throw new Refused(`${userId} has sent ${botId} too many messages`, 'too_many')
      }
      if (slack) {
        this.run(
          `INSERT INTO conversations (external_id, bot_id, channel, thread_ts) VALUES (?, ?, ?, ?)
           ON CONFLICT DO UPDATE SET channel = excluded.channel, thread_ts = excluded.thread_ts`,
          slack.externalId,
          botId,
          slack.channel,
          slack.threadTs
        )
      }
      const externalId =
        slack?.externalId ?? message.conversation ?? this.newConversation(botId, now)
      const conversation = this.get<Conversation>(
        'SELECT * FROM conversations WHERE external_id = ? AND bot_id = ?',
        externalId,
        botId
      )
      if (!conversation) {
        throw new Refused(`no conversation ${externalId} with ${botId}`)
      }
      // Behind a start still on its way, a message continues that start's chat.
      const starting = this.get(
        `SELECT 1 FROM deliveries WHERE external_id = ? AND kind = 'start'
           AND state IN ('queued', 'leased', 'received')`,
        externalId
      )
      const asker: ConnectorAsker = {
        userId,
        role,
        place: { kind: slack?.place ?? 'public_channel', id: slack?.channel ?? TEST_CHANNEL_ID },
        text,
        context: slack?.context ?? [],
        ...(slack?.name ? { name: slack.name } : {}),
        ...(slack ? slackLinks(bot.slack!.teamId, slack) : {})
      }
      const bare = slack?.bare ? { bareMention: true } : {}
      // When it was written: it may have been missed for hours, and a day is all it may wait.
      const askedAt = slack ? Math.min(now, Math.floor(Number(slack.ts) * 1000)) : now
      const deliveryId = this.enqueue(
        externalId,
        userId,
        conversation.has_chat || starting
          ? {
              kind: 'send',
              text,
              asker,
              askedAt,
              ...bare,
              ...(slack?.mentioned ? { mentioned: true } : {})
            }
          : {
              ...startOf(bot),
              prompt: text,
              mentioned: slack?.mentioned ?? true,
              asker,
              askedAt,
              ...bare
            },
        askedAt + CONNECTOR_LIMITS.requestWaitMs,
        { now, slackTs: slack?.ts }
      )
      this.run(
        `UPDATE conversations SET last_ts = coalesce(?, last_ts), active_at = ?, person = iif(channel LIKE 'D%', ?, NULL)
         WHERE external_id = ?`,
        slack?.ts ?? null,
        now,
        userId,
        externalId
      )
      return { conversation: externalId, deliveryId }
    })
  }

  /** Queues a press on an open prompt's option. `expiresAt`: when it is too late to hand it over. */
  answer(
    press: {
      conversation: string
      userId: string
      optionId: string
      promptId?: string | undefined
      pressedAt?: number
    },
    now: number,
    expiresAt = now + CONNECTOR_LIMITS.deliveryTtlMs
  ): string {
    return this.tx(() => {
      const { conversation, userId, optionId, promptId, pressedAt = now } = press
      const { bot_id: botId, channel } = this.conversation(conversation)
      this.admitOwner(botId, userId)
      const offers = this.all<{ id: number; body: string; underWay: number }>(
        `SELECT id, body, EXISTS (SELECT 1 FROM deliveries d WHERE d.prompt = prompts.id
           AND d.state IN ('queued', 'leased', 'received')) AS underWay
         FROM prompts WHERE external_id = ? AND open = 1`,
        conversation
      )
        .map(({ id, body, underWay }) => ({ ...(JSON.parse(body) as ConnectorPendingPrompt), id, underWay }))
        .filter(
          (prompt) =>
            optionsOf(prompt).includes(optionId) && (!promptId || prompt.promptId === promptId)
        )
      const [prompt] = offers
      if (!prompt) {
        throw new Refused(`no open prompt in ${conversation} offers ${optionId}`, 'closed')
      }
      // Never guess: one of them may approve another command.
      if (offers.length > 1) {
        throw new Refused(`several open prompts offer ${optionId}; name one with --prompt`)
      }
      if (prompt.underWay) {
        throw new Refused(`that prompt is being answered already`, 'already')
      }
      return this.enqueue(
        conversation,
        userId,
        {
          kind: 'answer',
          promptId: prompt.promptId,
          optionId,
          // Orca makes a message of this answer, and without its author the agent takes it for a stranger's.
          ...(prompt.outlivesTurn && prompt.kind === 'question'
            ? {
                asker: {
                  userId,
                  role: 'owner',
                  place: {
                    kind: channel?.startsWith('D') ? 'direct_message' : 'channel',
                    id: channel ?? TEST_CHANNEL_ID
                  },
                  text: prompt.options.find(({ id }) => id === optionId)?.label.trim() || optionId,
                  context: []
                },
                askedAt: pressedAt
              }
            : {})
        },
        expiresAt,
        { now, prompt: prompt.id }
      )
    })
  }

  /** Queues a stop for the running turn; with `meant`, as `TURN` names one, only if that one still runs. */
  cancel(
    externalId: string,
    userId: string,
    now: number,
    meant?: string,
    expiresAt = now + CONNECTOR_LIMITS.deliveryTtlMs
  ): string {
    return this.tx(() => {
      this.admitOwner(this.botIdOf(externalId), userId)
      const { turn_id: turnId, turn } = this.get<Conversation & { turn: string | null }>(
        `SELECT c.*, ${TURN} AS turn FROM conversations c WHERE external_id = ?`,
        externalId
      )!
      if (turnId === null || (meant !== undefined && meant !== turn)) {
        throw new Refused(`no turn is running in ${externalId}`, 'not_running')
      }
      if (this.get(`SELECT 1 FROM conversations c WHERE c.external_id = ? AND ${STOPPING}`, externalId)) {
        throw new Refused(`${externalId} is stopping already`, 'already')
      }
      return this.enqueue(
        externalId,
        userId,
        { kind: 'cancel', turnId },
        expiresAt,
        { now }
      )
    })
  }

  private conversation(externalId: string): Conversation {
    const row = this.get<Conversation>(
      'SELECT * FROM conversations WHERE external_id = ?',
      externalId
    )
    if (!row) {
      throw new Refused(`no conversation ${externalId}`)
    }
    return row
  }

  private botIdOf(externalId: string): string {
    return this.conversation(externalId).bot_id
  }

  /** Named as a Slack thread is, since Orca reads the workspace, channel and thread out of the id. */
  private newConversation(botId: string, now: number): string {
    const micros = String(randomBytes(4).readUInt32BE() % 1_000_000).padStart(6, '0')
    const thread = `${Math.floor(now / 1000)}.${micros}`
    const externalId = `${TEST_TEAM_ID}:${TEST_CHANNEL_ID}:${thread}:${testBotUserId(botId)}`
    this.run('INSERT INTO conversations (external_id, bot_id) VALUES (?, ?)', externalId, botId)
    return externalId
  }

  /** `at`: the place in the conversation's order a replacement takes over. `slackTs`: the message that
   *  asked, which shows how the request goes. `prompt`: the question an answer is for. */
  private enqueue(
    externalId: string,
    author: string,
    work: Record<string, unknown> & { kind: string },
    expiresAt: number,
    more: { now: number; at?: number; slackTs?: string | null | undefined; prompt?: number }
  ): string {
    const seq =
      more.at ??
      this.get<{ next: number }>(
        'SELECT coalesce(max(seq), 0) + 1 AS next FROM deliveries WHERE external_id = ?',
        externalId
      )!.next
    const delivery = ConnectorDeliverySchema.parse({
      ...work,
      // Orca sends the answers it kept in the order of these ids, so they sort as the messages came.
      deliveryId: `${String(seq).padStart(10, '0')}-${randomUUID()}`,
      seq,
      expiresAt,
      conversation: { source: 'slack', externalId }
    })
    this.run(
      `INSERT INTO deliveries
         (id, external_id, seq, kind, author, body, state, expires_at, created_at, slack_ts, prompt)
       VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`,
      delivery.deliveryId,
      externalId,
      seq,
      delivery.kind,
      author,
      JSON.stringify(delivery),
      expiresAt,
      more.now,
      more.slackTs ?? null,
      more.prompt ?? null
    )
    return delivery.deliveryId
  }

  // --- The computer's side ---

  private isCurrent(computerId: number, helloRev: number): boolean {
    return (
      this.get<{ hello_rev: number }>('SELECT hello_rev FROM computers WHERE id = ?', computerId)
        ?.hello_rev === helloRev
    )
  }

  /** `bots`: the computer's full list, or undefined to keep the last one. Returns the new revision. */
  hello(
    computerId: number,
    bots: readonly Pick<ConnectorBot, 'id' | 'agent' | 'members'>[] | undefined,
    now: number,
    host: string
  ): number {
    return this.tx(() => {
      if (bots) {
        this.run(
          `INSERT OR REPLACE INTO computer_hosts (computer_id, host, bots, token_hash)
           SELECT id, ?, ?, token_hash FROM computers WHERE id = ?`,
          host,
          JSON.stringify(bots.map(({ id }) => id)),
          computerId
        )
        this.run(`UPDATE bots SET agent = NULL, members = '[]' WHERE computer_id = ?`, computerId)
        for (const bot of bots) {
          this.run(
            'UPDATE bots SET agent = ?, members = ? WHERE id = ? AND computer_id = ?',
            bot.agent,
            JSON.stringify(bot.members),
            bot.id,
            computerId
          )
        }
        for (const { id } of this.all('SELECT id FROM bots WHERE computer_id = ?', computerId)) {
          this.blockLostAccess(String(id))
        }
      }
      return this.get<{ hello_rev: number }>(
        `UPDATE computers SET hello_rev = hello_rev + 1, events_seq = -1, unsettled_due = 1, seen_at = ?
         WHERE id = ? RETURNING hello_rev`,
        now,
        computerId
      )!.hello_rev
    })
  }

  /**
   * The computer that has this token's connected bots, when a hello comes from another one; else null.
   * Orca makes a bot's id at random and keeps it through restarts, updates and renames, so a hello that shares
   * a bot with the last one is from the same computer. So is one from a host of the same name, as after a
   * reinstall, but not while the first still polls. That the first is quiet proves nothing about a host of
   * another name: the first may be asleep. `bots`: undefined when the hello leaves them out.
   */
  otherHost(
    computerId: number,
    bots: readonly Pick<ConnectorBot, 'id'>[] | undefined,
    now: number,
    host: string
  ): { computer: string; host: string; sameName: boolean } | null {
    const kept = this.get<{ name: string; seen_at: number; host: string; bots: string }>(
      `SELECT name, seen_at, host, bots FROM computers JOIN computer_hosts h ON computer_id = id
       WHERE id = ? AND h.token_hash = computers.token_hash`,
      computerId
    )
    const working = this.all<{ id: string }>(
      'SELECT id FROM bots WHERE computer_id = ? AND connected = 1 AND agent IS NOT NULL',
      computerId
    )
    if (!kept || !working.length) {
      return null
    }
    const sameName = kept.host === host
    if (!bots) {
      // Only the name can tell, and there may be none yet.
      return sameName || !kept.host ? null : { computer: kept.name, host: kept.host, sameName }
    }
    // Until its first hello to this version, only its connected bots are known.
    const known = new Set([...working.map(({ id }) => id), ...(JSON.parse(kept.bots) as string[])])
    // Without any bots, it is the same computer after its last one was deleted or bots were turned off.
    const same =
      bots.some(({ id }) => known.has(id)) ||
      (sameName && (!bots.length || kept.seen_at <= now - COMPUTER_GONE_MS))
    return same ? null : { computer: kept.name, host: kept.host, sameName }
  }

  /** Has every computer say hello again. Only the answer to that tells it what this server takes, and after a
   *  quick restart it would go on under the answer of the version before. */
  askHellos(): void {
    this.run('UPDATE computers SET hello_rev = hello_rev + 1')
  }

  /** A computer that polls is there; one gone quiet shows no bot of its as working. */
  seen(computerId: number, now: number): void {
    this.run('UPDATE computers SET seen_at = ? WHERE id = ?', now, computerId)
  }

  /** Ends what no computer took in time. Also run on a timer, for a computer that never comes back. */
  expire(now: number): void {
    this.tx(() => {
      const late = this.all<Delivery>(
        `SELECT * FROM deliveries
         WHERE (state = 'queued' AND expires_at <= ?) OR (state = 'leased' AND expires_at + ? <= ?)`,
        now,
        CONNECTOR_LIMITS.leasedExpiryGraceMs,
        now
      )
      for (const delivery of late) {
        this.run(`UPDATE deliveries SET state = 'expired' WHERE id = ?`, delivery.id)
        this.undelivered(delivery, 'expired', now)
      }
    })
  }

  /** Orca will send no reply for this request, so its author is told from here. */
  private undelivered(delivery: Delivery, reason: string, now: number): void {
    this.run('UPDATE deliveries SET ended = ? WHERE id = ?', 'undelivered', delivery.id)
    if (delivery.slack_ts) {
      this.saveReply(
        delivery.external_id,
        { key: `undelivered:${delivery.id}`, outcome: 'undelivered', detail: reason },
        now
      )
    }
  }

  /** What a poll hands over now, leasing it; null under any hello but the current one. */
  poll(
    computerId: number,
    helloRev: number,
    now: number
  ): { unsettled: string[][]; deliveries: ConnectorDelivery[] } | null {
    return this.tx(() => {
      if (!this.isCurrent(computerId, helloRev)) {
        return null
      }
      this.expire(now)
      const mine = `JOIN conversations c ON c.external_id = d.external_id
        JOIN bots b ON b.id = c.bot_id AND b.computer_id = ?`
      const due = this.run(
        'UPDATE computers SET unsettled_due = 0 WHERE id = ? AND unsettled_due = 1',
        computerId
      )
      const unsettled = due
        ? this.all(
            `SELECT d.id, d.external_id FROM deliveries d ${mine} WHERE d.state = 'received'`,
            computerId
          )
        : []
      // One conversation's deliveries go one at a time: the next once the last is received or over. One past
      // its time may be with its computer, so its result is waited for, but it isn't handed out again.
      const rows = this.all<{ id: string; body: string }>(
        `SELECT d.id, d.body FROM deliveries d ${mine}
         WHERE b.connected = 1 AND b.agent IS NOT NULL AND d.expires_at > ?
           AND (d.state = 'queued' OR (d.state = 'leased' AND d.leased_until <= ?))
           AND NOT EXISTS (SELECT 1 FROM deliveries e WHERE e.external_id = d.external_id
             AND e.seq < d.seq AND e.state IN ('queued', 'leased'))
         ORDER BY d.rowid LIMIT ?`,
        computerId,
        now,
        now,
        CONNECTOR_LIMITS.maxDeliveriesPerPoll
      )
      for (const { id } of rows) {
        this.run(
          `UPDATE deliveries SET state = 'leased', leased_until = ? WHERE id = ?`,
          now + CONNECTOR_LIMITS.leaseMs,
          id
        )
      }
      return {
        unsettled: unsettled.map((row) => [String(row.id), String(row.external_id)]),
        deliveries: rows.map(({ body }) => JSON.parse(body) as ConnectorDelivery)
      }
    })
  }

  /** The acks that changed something; null under any hello but the current one, with nothing applied. */
  acks(
    computerId: number,
    helloRev: number,
    acks: ConnectorAcksRequest['acks'],
    now: number
  ): ConnectorAcksRequest['acks'] | null {
    return this.tx(() => {
      if (!this.isCurrent(computerId, helloRev)) {
        return null
      }
      const applied: ConnectorAcksRequest['acks'] = []
      for (const ack of acks) {
        const delivery = this.get<Delivery>(
          `SELECT d.* FROM deliveries d JOIN conversations c ON c.external_id = d.external_id
             JOIN bots b ON b.id = c.bot_id WHERE d.id = ? AND b.computer_id = ?`,
          ack.deliveryId,
          computerId
        )
        // The first done wins, and a received that lands after it changes nothing.
        if (!delivery || delivery.state === 'done' || delivery.state === ack.step) {
          continue
        }
        applied.push(ack)
        if (ack.step === 'received') {
          this.run(`UPDATE deliveries SET state = 'received' WHERE id = ?`, ack.deliveryId)
          continue
        }
        this.run(
          `UPDATE deliveries SET state = 'done', result = ? WHERE id = ?`,
          JSON.stringify(ack.result),
          ack.deliveryId
        )
        this.settle(delivery, ack.result, now)
      }
      return applied
    })
  }

  private settle(row: Delivery, result: ConnectorDeliveryResult, now: number): void {
    const delivery = JSON.parse(row.body) as ConnectorDelivery
    const externalId = row.external_id
    const accepted = result.outcome === 'accepted'
    const reason = result.outcome === 'refused' ? result.reason : null
    this.run('UPDATE conversations SET active_at = ? WHERE external_id = ?', now, externalId)
    if (delivery.kind === 'start' && accepted) {
      this.run('UPDATE conversations SET has_chat = 1 WHERE external_id = ?', externalId)
    }
    // Orca doesn't report an answer it took from here, so the prompt closes on the answer's own result.
    if (row.prompt !== null && (accepted || reason === 'prompt_not_pending')) {
      this.closePrompt(row.prompt, accepted ? 'answered' : 'gone')
      // Where no turn waited for it, the answer starts one, shown and stopped like a message's: the card
      // stands for that message.
      this.run(
        `UPDATE deliveries SET slack_ts = (SELECT s.ts FROM slack_posts s JOIN prompts p ON s.key = 'prompt:' || p.id
           WHERE p.id = deliveries.prompt AND p.closed = 'answered' AND ${OUTLIVES}) WHERE id = ?`,
        row.id
      )
    }
    // Orca says so when it deleted the chat while this server was away, or as it finds it deleted.
    const chatGone = reason === CHAT_GONE_REFUSAL || reason === 'external_conversation_not_found'
    if (delivery.kind !== 'start' && delivery.kind !== 'send') {
      // Unless another chat has the thread by now.
      if (chatGone && this.get(
        `SELECT 1 FROM prompts p JOIN conversations c ON c.external_id = p.external_id AND c.pane_key = p.pane_key
         WHERE p.id = ?`,
        row.prompt
      )) {
        this.unlinked(externalId)
      }
      return
    }
    if (accepted) {
      // The chat that took it can be deleted by now, and its answer can have come before.
      const ended = result.muted ? 'quiet' : this.conversation(externalId).has_chat ? null : 'gone'
      if (ended) {
        this.run(`UPDATE deliveries SET ended = ? WHERE id = ? AND coalesce(ended, 'lost') = 'lost'`, ended, row.id)
      }
      return
    }
    // The chat was deleted in Orca: the same words start a new one, in the same place in the order.
    if (delivery.kind === 'send' && chatGone) {
      this.unlinked(externalId)
      const bot = this.bot(this.botIdOf(externalId))
      if (row.state === 'blocked' || !bot?.agent || !mayAsk(bot, row.author)) {
        this.run(`UPDATE deliveries SET ended = 'blocked' WHERE id = ?`, row.id)
        return
      }
      const { text, askedAt, expiresAt, seq, mentioned = false, bareMention } = delivery
      const asker = delivery.asker && { ...delivery.asker, role: roleOf(bot, row.author) }
      // The new delivery takes over the message it came from.
      this.run(
        `UPDATE deliveries SET slack_ts = NULL, ended = 'restarted' WHERE id = ?`,
        row.id
      )
      const id = this.enqueue(
        externalId,
        row.author,
        { ...startOf(bot), prompt: text, mentioned, asker, askedAt, bareMention },
        expiresAt,
        { now, at: seq, slackTs: row.slack_ts }
      )
      this.run(
        'UPDATE deliveries SET reaction = (SELECT reaction FROM deliveries WHERE id = ?) WHERE id = ?',
        row.id,
        id
      )
      return
    }
    this.undelivered(row, reason ?? result.outcome, now)
  }

  /** Orca no longer has the conversation's chat, nor the questions it asked. */
  private unlinked(externalId: string): void {
    this.run(
      'UPDATE conversations SET has_chat = 0, pane_key = NULL, turn_id = NULL WHERE external_id = ?',
      externalId
    )
    this.closePrompts(externalId)
    // Also what was given up as lost: until this its question's card says that the agent may still wait. A
    // message still on its way stays, since it may start the next chat.
    this.run(
      `UPDATE deliveries SET ended = 'gone' WHERE external_id = ? AND coalesce(ended, 'lost') = 'lost'
         AND (state = 'done' OR (state = 'received' AND kind = 'answer'))`,
      externalId
    )
  }

  /** False under any hello but the current one. A batch already applied changes nothing. */
  events(
    computerId: number,
    helloRev: number,
    seq: number,
    events: readonly ReadEvent[],
    now: number
  ): boolean {
    return this.tx(() => {
      if (!this.isCurrent(computerId, helloRev)) {
        return false
      }
      const fresh = this.run(
        'UPDATE computers SET events_seq = ? WHERE id = ? AND events_seq < ?',
        seq,
        computerId,
        seq
      )
      if (fresh) {
        for (const event of events) {
          this.applyEvent(computerId, event, now)
        }
      }
      return true
    })
  }

  private hosts(computerId: number, conversation: { source: string; externalId: string }): boolean {
    return (
      conversation.source === 'slack' &&
      this.get(
        `SELECT 1 FROM conversations c JOIN bots b ON b.id = c.bot_id
         WHERE c.external_id = ? AND b.computer_id = ?`,
        conversation.externalId,
        computerId
      ) !== undefined
    )
  }

  private applyEvent(computerId: number, event: ReadEvent, now: number): void {
    if (event.kind === 'snapshot') {
      for (const { externalId, paneKey, working, turnId, prompt } of event.conversations) {
        if (!this.hosts(computerId, { source: 'slack', externalId })) {
          continue
        }
        this.linked(externalId, paneKey)
        const awaited = !!prompt && !prompt.outlivesTurn
        this.run(
          'UPDATE conversations SET turn_id = ? WHERE external_id = ?',
          // A turn that waits for an answer is still running, though not at work.
          working || awaited ? (turnId ?? null) : null,
          externalId
        )
        if (prompt !== undefined) {
          // Orca forgets a thread's turn and question when it restarts, though the agent still waits.
          if (!prompt && !working) {
            this.run(`UPDATE prompts SET open = 0, closed = 'lost' WHERE external_id = ? AND open = 1`, externalId)
          }
          // It has room for one question: one that is waited for hides one that isn't.
          this.closePrompts(
            externalId,
            `prompt_id IS ? OR (? AND ${OUTLIVES})`,
            prompt?.promptId ?? null,
            Number(awaited)
          )
        }
        if (prompt) {
          this.openPrompt(externalId, paneKey, prompt)
        }
      }
      return
    }
    if (!this.hosts(computerId, event.conversation)) {
      return
    }
    const { externalId } = event.conversation
    this.run('UPDATE conversations SET active_at = ? WHERE external_id = ?', now, externalId)
    switch (event.kind) {
      case 'linked':
        this.linked(externalId, event.paneKey)
        break
      case 'unlinked':
        // One for a chat already replaced leaves the new chat linked.
        if ((this.conversation(externalId).pane_key ?? event.paneKey) === event.paneKey) {
          this.unlinked(externalId)
        }
        break
      case 'turn-started':
        this.linked(externalId, event.paneKey)
        this.run(
          'UPDATE conversations SET turn_id = ? WHERE external_id = ?',
          event.at,
          externalId
        )
        // Orca may say nothing more of what the turn before asked.
        this.closePrompts(externalId, `turn_id IS ? OR ${OUTLIVES}`, event.at)
        break
      case 'prompt':
        if (event.answered) {
          // Asked twice in the same words, it may be the one before: then the owner answers in Orca.
          const told = this.promptTold(externalId, event.paneKey, event.prompt)
          if (told) {
            this.closePrompt(told.id, 'elsewhere', event.answeredWith)
          }
        } else {
          this.linked(externalId, event.paneKey)
          this.openPrompt(externalId, event.paneKey, event.prompt)
        }
        break
      case 'turn-ended':
        // Its questions end with it, and Orca doesn't say so. Orca sends ends again after it was away, so one
        // can be of an earlier turn or chat. When in doubt the question stays: Orca turns down a late answer.
        if (
          this.run(
            `UPDATE conversations SET turn_id = NULL
             WHERE external_id = ? AND pane_key = ? AND turn_id <= ?`,
            externalId,
            event.paneKey,
            event.turnId
          )
        ) {
          this.closePrompts(externalId, OUTLIVES)
        }
        // Its words are posted however late they come.
        // stateOnly: the answer comes as a reply. local: the owner typed in Orca, which stays there.
        if (event.lastAssistantMessage && !event.stateOnly && event.origin !== 'local') {
          this.saveReply(externalId, {
            key: `turn:${event.paneKey}:${event.turnId}`,
            turnId: event.turnId,
            outcome: 'answered',
            text: event.lastAssistantMessage
          }, now)
        }
        break
      case 'reply':
        this.saveReply(externalId, {
          key: `answer:${event.answerDeliveryId}`,
          turnId: event.turnId,
          answerDeliveryId: event.answerDeliveryId,
          outcome: event.outcome,
          text: event.prose,
          detail: event.failure?.category ?? (event.toolsRan ? 'tools_ran' : undefined)
        }, now)
        this.run(
          `UPDATE deliveries SET ended = ? WHERE external_id = ?
             AND id IN (SELECT value FROM json_each(?))`,
          event.outcome,
          externalId,
          JSON.stringify(event.deliveryIds)
        )
        break
      // Sent only to a server that lists them, or nothing to keep.
      case 'acts-for':
      case 'workers':
      case 'activity':
        break
    }
  }

  /** Another chat than before has none of that one's turns and questions. */
  private linked(externalId: string, paneKey: string): void {
    this.run(
      `UPDATE conversations SET has_chat = 1, pane_key = ?1, turn_id = iif(pane_key IS ?1, turn_id, NULL)
       WHERE external_id = ?2`,
      paneKey,
      externalId
    )
    this.closePrompts(externalId, 'pane_key IS ?', paneKey)
  }

  /** The last time a chat asked a question in these words; with `turnId`, in that turn. */
  private promptTold(externalId: string, paneKey: string, prompt: ConnectorPendingPrompt, turnId: number | null = null) {
    return this.get<{ id: number; newest: number }>(
      `SELECT id, id = (SELECT max(id) FROM prompts WHERE external_id = ?1 AND prompt_id = ?2) AS newest
       FROM prompts WHERE external_id = ?1 AND prompt_id = ?2 AND pane_key = ?3 AND body = ?4
         AND (?5 IS NULL OR turn_id IS ?5) ORDER BY id DESC LIMIT 1`,
      externalId,
      prompt.promptId,
      paneKey,
      JSON.stringify(prompt),
      turnId
    )
  }

  private openPrompt(externalId: string, paneKey: string, prompt: ConnectorPendingPrompt): void {
    // A question from work this conversation didn't ask for is not its people's to see.
    if (prompt.raisedBy === 'orca') {
      return
    }
    const { turn_id: turnId } = this.conversation(externalId)
    const told = this.promptTold(externalId, paneKey, prompt, prompt.outlivesTurn ? null : turnId)
    if (told?.newest) {
      // The same one, told again. Once answered it never opens again: this news is older than the answer.
      this.run(
        `UPDATE prompts SET open = 1, closed = NULL, shown = nullif(shown, 'final')
         WHERE id = ? AND closed IN ('gone', 'lost')`,
        told.id
      )
      return
    }
    // Of those that outlive their turn only the newest is open, and Orca doesn't say that it replaced one.
    this.closePrompts(
      externalId,
      `prompt_id IS NOT ? AND NOT (? AND ${OUTLIVES})`,
      prompt.promptId,
      Number(!!prompt.outlivesTurn)
    )
    // Orca restarted and gave its options other ids: it is asked here now, so no card of before waits for it.
    this.run(
      `UPDATE prompts SET closed = 'gone' WHERE external_id = ? AND prompt_id = ? AND pane_key = ? AND closed = 'lost'`,
      externalId,
      prompt.promptId,
      paneKey
    )
    this.run(
      `INSERT INTO prompts (external_id, prompt_id, pane_key, turn_id, body, open)
       VALUES (?, ?, ?, ?, ?, 1)`,
      externalId,
      prompt.promptId,
      paneKey,
      turnId,
      JSON.stringify(prompt)
    )
  }

  private closePrompt(id: number, closed: string, answeredWith?: string): void {
    // The end of a turn can overtake the word that its question was answered from here.
    this.run(
      `UPDATE prompts SET open = 0, closed = ?1, answered_with = ?2, shown = nullif(shown, 'final')
       WHERE id = ?3 AND (open = 1 OR (?1 = 'answered' AND closed IN ('gone', 'lost')))`,
      closed,
      answeredWith ?? null,
      id
    )
    this.takeBackAnswers('id = ?', id)
  }

  /** Closes a conversation's open questions, all but those that `keep` holds for. */
  private closePrompts(externalId: string, keep = '0', ...values: (string | number | null)[]): void {
    this.run(
      `UPDATE prompts SET open = 0, closed = 'gone' WHERE external_id = ? AND open = 1 AND NOT (${keep})`,
      externalId,
      ...values
    )
    this.takeBackAnswers('external_id = ?', externalId)
  }

  /** Takes back the answers still waiting for questions that are closed. One that is with its computer
   *  already may have been given all the same, and its result still counts. */
  private takeBackAnswers(of: string, value: string | number): void {
    this.run(
      `UPDATE deliveries SET state = 'blocked', ended = 'blocked' WHERE state IN ('queued', 'leased')
         AND prompt IN (SELECT id FROM prompts WHERE ${of} AND open = 0)`,
      value
    )
  }

  /** A message the agent posts itself; null when the conversation isn't this computer's. */
  postReply(computerId: number, reply: ConnectorReplyRequest, now: number): number | null {
    return this.tx(() =>
      this.hosts(computerId, reply.conversation)
        ? this.saveReply(reply.conversation.externalId, {
            key: `reply:${reply.replyId}`,
            turnId: reply.turnId,
            answerDeliveryId: reply.answerDeliveryId,
            outcome: 'answered',
            text: reply.text
          }, now)
        : null
    )
  }

  /**
   * Saves a reply once and returns its number. A retry repeats its key. The same answer can also come
   * another way, under another key: then it has the same words for the same turn or delivery. The words
   * must match, because a note the agent posts mid-turn names the delivery its final answer will.
   */
  private saveReply(
    externalId: string,
    reply: {
      key: string
      turnId?: number | undefined
      answerDeliveryId?: string | undefined
      outcome: string
      text?: string | undefined
      detail?: string | undefined
    },
    now: number
  ): number {
    const { key, turnId, answerDeliveryId, outcome, text, detail } = reply
    const saved = this.get<{ id: number }>(
      `SELECT id FROM replies WHERE external_id = ?1 AND key = ?2
       UNION ALL
       SELECT id FROM replies WHERE external_id = ?1 AND turn_id = ?3 AND text = ?5
       UNION ALL
       SELECT id FROM replies WHERE external_id = ?1 AND answer_delivery_id = ?4 AND text = ?5
       LIMIT 1`,
      externalId,
      key,
      turnId ?? -1,
      answerDeliveryId ?? '',
      text ?? ''
    )
    return (
      saved?.id ??
      this.get<{ id: number }>(
        `INSERT INTO replies
           (external_id, key, turn_id, answer_delivery_id, outcome, text, detail, created_at, posted)
         SELECT external_id, ?2, ?3, ?4, ?5, ?6, ?7, ?8, iif(channel IS NULL, NULL, 0)
         FROM conversations WHERE external_id = ?1 RETURNING id`,
        externalId,
        key,
        turnId ?? null,
        answerDeliveryId ?? null,
        outcome,
        text ?? null,
        detail ?? null,
        now
      )!.id
    )
  }

  // --- For the command line ---

  /** A bot's conversations, or one of them, with everything known about each. Those that only hold its own
   *  posts (SlackStore.postsIn) are none. */
  show(botId: string, conversation?: string) {
    return this.all<Conversation>(
      `SELECT * FROM conversations WHERE bot_id = ? AND external_id = coalesce(nullif(?, ''), external_id)
         AND external_id NOT LIKE 'post:%'`,
      botId,
      conversation ?? ''
    ).map(({ external_id: id, turn_id: runningTurn }) => ({
      conversation: id,
      runningTurn,
      deliveries: this.all<Record<'id' | 'kind' | 'author' | 'state', string> & Record<'result' | 'ended', string | null>>(
        'SELECT id, kind, author, state, result, ended FROM deliveries WHERE external_id = ? ORDER BY seq, rowid',
        id
      ).map((row) => ({
        ...row,
        result: row.result ? (JSON.parse(row.result) as ConnectorDeliveryResult) : null
      })),
      openPrompts: this.all<{ body: string }>(
        'SELECT body FROM prompts WHERE external_id = ? AND open = 1',
        id
      ).map(({ body }) => JSON.parse(body) as ConnectorPendingPrompt),
      replies: this.all('SELECT id, outcome, detail, text, posted FROM replies WHERE external_id = ? ORDER BY id', id)
    }))
  }
}

/** A start's place is the bot's own chats: Orca reads base64url of ["bot", id]. */
function startOf(bot: Bot) {
  return {
    kind: 'start',
    agent: bot.agent,
    placeId: Buffer.from(JSON.stringify(['bot', bot.id])).toString('base64url')
  }
}

/** Whom besides its owner a bot takes requests from. */
export const othersOf = (bot: Bot): string[] => (bot.slack?.onlyOwner ? [] : bot.members)

export const mayAsk = (bot: Bot, userId: string): boolean =>
  canAskBot({ ownerUserId: bot.owner, members: othersOf(bot) }, userId)

/** The thread's address and the message's own, by which Orca links back to it. */
function slackLinks(teamId: string, { channel, threadTs, ts }: SlackSource) {
  const root = threadTs ?? ts
  return {
    url: `https://app.slack.com/client/${teamId}/${channel}/thread/${channel}-${root}`,
    messageRef: `slack:${teamId}:${channel}:${root}:${ts}`
  }
}

const roleOf = (bot: Bot, userId: string): ConnectorAsker['role'] =>
  userId === bot.owner ? 'owner' : 'member'

/** SQL for a question the agent doesn't wait for: it stays when the turn ends, and any words answer it. */
const OUTLIVES = `coalesce(body ->> 'outlivesTurn', 0)`

/** SQL that names the running turn of a conversation `c`; null without one. Turns are numbered by when they
 *  began, which two chats can have in common. */
export const TURN = `c.turn_id || ':' || c.pane_key`

/** SQL for a conversation `c` whose running turn was told to stop. */
export const STOPPING = `EXISTS (SELECT 1 FROM deliveries x WHERE x.external_id = c.external_id
  AND x.kind = 'cancel' AND x.body ->> 'turnId' = c.turn_id AND (x.state IN ('queued', 'leased', 'received')
    OR (x.state = 'done' AND x.result ->> 'outcome' = 'accepted')))`

const optionsOf = (prompt: ConnectorPendingPrompt): string[] =>
  prompt.kind === 'unsupported' ? [] : prompt.options.map((option) => option.id)
