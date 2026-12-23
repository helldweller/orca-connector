// Everything the server remembers, in one SQLite file. The CLI and the running server open it side by
// side, and every method that writes is one transaction, so a crash never leaves half a step behind.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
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

const SCHEMA = `
CREATE TABLE IF NOT EXISTS computers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  token_hash BLOB,                          -- SHA-256; null once revoked
  hello_rev INTEGER NOT NULL DEFAULT 0,     -- only ever grows
  events_seq INTEGER NOT NULL DEFAULT -1,   -- last event batch applied under that hello
  unsettled_due INTEGER NOT NULL DEFAULT 0  -- the first poll after a hello lists unsettled deliveries
) STRICT;
CREATE TABLE IF NOT EXISTS bots (
  id TEXT PRIMARY KEY,
  computer_id INTEGER NOT NULL REFERENCES computers(id),
  owner TEXT NOT NULL,
  members TEXT NOT NULL DEFAULT '[]',       -- "Who can ask", as the computer's last hello listed it
  agent TEXT,                               -- null while the computer's last hello doesn't list the bot
  connected INTEGER NOT NULL DEFAULT 0      -- the owner finished Connect Slack in Orca
) STRICT;
CREATE TABLE IF NOT EXISTS conversations (
  external_id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id),
  has_chat INTEGER NOT NULL DEFAULT 0,      -- Orca has a chat for it: the next message is a send
  pane_key TEXT,
  turn_id INTEGER                           -- the running turn, which a stop names
) STRICT;
CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY,
  external_id TEXT NOT NULL REFERENCES conversations(external_id),
  seq INTEGER NOT NULL,                     -- order within the conversation
  kind TEXT NOT NULL,
  author TEXT NOT NULL,
  body TEXT NOT NULL,                       -- as sent; never changes, since Orca refuses a reused id
  state TEXT NOT NULL,                      -- queued | leased | received | done | expired | blocked
  leased_until INTEGER,
  expires_at INTEGER NOT NULL,
  result TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS deliveries_by_state ON deliveries (state, external_id, seq);
CREATE TABLE IF NOT EXISTS prompts (
  external_id TEXT NOT NULL REFERENCES conversations(external_id),
  prompt_id TEXT NOT NULL,
  body TEXT NOT NULL,
  open INTEGER NOT NULL,
  PRIMARY KEY (external_id, prompt_id)
) STRICT;
CREATE TABLE IF NOT EXISTS replies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  external_id TEXT NOT NULL REFERENCES conversations(external_id),
  key TEXT NOT NULL,                        -- what a retry repeats: answer:, turn: or reply:
  turn_id INTEGER,
  answer_delivery_id TEXT,
  outcome TEXT NOT NULL,
  text TEXT,
  UNIQUE (external_id, key)
) STRICT;
-- The words are in the index so that finding a reply never means reading a whole turn's replies.
CREATE INDEX IF NOT EXISTS replies_by_turn ON replies (external_id, turn_id, text)
  WHERE turn_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS replies_by_answer ON replies (external_id, answer_delivery_id, text)
  WHERE answer_delivery_id IS NOT NULL;
`

// Until there is a Slack to ask, a bot's workspace, app and user are made up from its id.
export const TEST_TEAM_ID = 'T0TEST'
const TEST_CHANNEL_ID = 'C0TEST'
const testId = (prefix: string, botId: string): string =>
  prefix + createHash('sha256').update(botId).digest('hex').slice(0, 10).toUpperCase()
export const testAppId = (botId: string): string => testId('A', botId)
export const testBotUserId = (botId: string): string => testId('U', botId)

const MAX_MESSAGE_CHARS = 40_000
const NO_HASH = Buffer.alloc(32)
const sha256 = (text: string): Buffer => createHash('sha256').update(text).digest()

/** A request the store turns down; `message` is for the person at the command line. */
export class Refused extends Error {}

export type Bot = {
  id: string
  owner: string
  members: string[]
  agent: string | null
  connected: boolean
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

type Row = Record<string, string | number | null | Uint8Array>
type Conversation = { external_id: string; bot_id: string; has_chat: number; turn_id: number | null }

export class Store {
  private readonly db: DatabaseSync

  constructor(path: string) {
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON')
    this.db.exec(SCHEMA)
  }

  close(): void {
    this.db.close()
  }

  private tx<T>(run: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const value = run()
      this.db.exec('COMMIT')
      return value
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private get<T = Row>(sql: string, ...args: (string | number)[]): T | undefined {
    return this.db.prepare(sql).get(...args) as T | undefined
  }

  private all<T = Row>(sql: string, ...args: (string | number)[]): T[] {
    return this.db.prepare(sql).all(...args) as T[]
  }

  private run(sql: string, ...args: (string | number | null | Uint8Array)[]): number {
    return Number(this.db.prepare(sql).run(...args).changes)
  }

  // --- Setup, from the command line ---

  issueToken(computer: string): string {
    return this.tx(() => {
      this.run('INSERT INTO computers (name) VALUES (?) ON CONFLICT DO NOTHING', computer)
      const row = this.get<{ id: number; token_hash: Uint8Array | null }>(
        'SELECT id, token_hash FROM computers WHERE name = ?',
        computer
      )!
      if (row.token_hash) {
        throw new Refused(`${computer} already has a token; revoke it first`)
      }
      const token = `oc_${row.id}_${randomBytes(32).toString('base64url')}`
      this.run('UPDATE computers SET token_hash = ? WHERE id = ?', sha256(token), row.id)
      return token
    })
  }

  /** The new revision ends a poll the computer already holds. */
  revokeToken(computer: string): void {
    const revoked = this.run(
      `UPDATE computers SET token_hash = NULL, hello_rev = hello_rev + 1
       WHERE name = ? AND token_hash IS NOT NULL`,
      computer
    )
    if (!revoked) {
      throw new Refused(`${computer} has no token`)
    }
  }

  /** Adds a bot, or changes its owner or computer. A change takes back what is still waiting: it was
   *  asked with the old owner's say, and the old computer may already be running it. */
  addBot(botId: string, computer: string, owner: string): void {
    this.tx(() => {
      const row = this.get<{ id: number }>('SELECT id FROM computers WHERE name = ?', computer)
      if (!row) {
        throw new Refused(`no computer named ${computer}; issue it a token first`)
      }
      this.run(
        `UPDATE deliveries SET state = 'blocked' WHERE state IN ('queued', 'leased')
           AND external_id IN (SELECT c.external_id FROM conversations c JOIN bots b ON b.id = c.bot_id
             WHERE b.id = ? AND (b.owner <> ? OR b.computer_id <> ?))`,
        botId,
        owner,
        row.id
      )
      // On another computer the bot waits for that one's hello and Connect Slack.
      this.run(
        `INSERT INTO bots (id, computer_id, owner) VALUES (?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET owner = excluded.owner, computer_id = excluded.computer_id,
           connected = connected AND computer_id = excluded.computer_id,
           agent = iif(computer_id = excluded.computer_id, agent, NULL),
           members = iif(computer_id = excluded.computer_id, members, '[]')`,
        botId,
        row.id,
        owner
      )
    })
  }

  // --- Access ---

  /** The computer a token belongs to, or null. */
  authenticate(token: string): number | null {
    const id = /^oc_(\d{1,15})_[\w-]{43}$/.exec(token)?.[1]
    const row = id && this.get<{ token_hash: Uint8Array | null }>(
      'SELECT token_hash FROM computers WHERE id = ?',
      Number(id)
    )
    const hash = (row && row.token_hash) || null
    const same = timingSafeEqual(sha256(token), hash ?? NO_HASH)
    return same && hash ? Number(id) : null
  }

  private readBot(row: Row | undefined): Bot | null {
    return row
      ? {
          id: String(row.id),
          owner: String(row.owner),
          members: JSON.parse(String(row.members)) as string[],
          agent: row.agent as string | null,
          connected: row.connected === 1
        }
      : null
  }

  /** A bot, only for the computer that hosts it. */
  botOf(computerId: number, botId: string): Bot | null {
    return this.readBot(
      this.get('SELECT * FROM bots WHERE id = ? AND computer_id = ?', botId, computerId)
    )
  }

  setConnected(computerId: number, botId: string, connected: boolean): void {
    this.run(
      'UPDATE bots SET connected = ? WHERE id = ? AND computer_id = ?',
      Number(connected),
      botId,
      computerId
    )
  }

  /** The one check of who may wake, answer or stop a bot. Orca trusts it and asks no one again. */
  private admit(botId: string, userId: string): { bot: Bot; role: ConnectorAsker['role'] } {
    const bot = this.readBot(this.get('SELECT * FROM bots WHERE id = ?', botId))
    if (!bot) {
      throw new Refused(`no bot ${botId}`)
    }
    if (!mayAsk(bot, userId)) {
      throw new Refused(`${userId} may not ask ${botId}`)
    }
    return { bot, role: roleOf(bot, userId) }
  }

  /** What someone asked before losing access must not wake the bot after. */
  private blockLostAccess(botId: string): void {
    const bot = this.readBot(this.get('SELECT * FROM bots WHERE id = ?', botId))
    if (bot) {
      this.run(
        `UPDATE deliveries SET state = 'blocked' WHERE state IN ('queued', 'leased')
           AND external_id IN (SELECT external_id FROM conversations WHERE bot_id = ?)
           AND author NOT IN (SELECT value FROM json_each(?))`,
        botId,
        JSON.stringify([bot.owner, ...bot.members])
      )
    }
  }

  // --- Work for a bot ---

  /** Queues a person's message: a new conversation, or the next message of one. */
  ask(
    message: { botId: string; userId: string; text: string; conversation?: string | undefined },
    now: number
  ): { conversation: string; deliveryId: string } {
    return this.tx(() => {
      const { botId, userId, text } = message
      const { bot, role } = this.admit(botId, userId)
      if (!bot.connected) {
        throw new Refused(`${botId} is not connected yet: finish Connect Slack for it in Orca`)
      }
      if (!bot.agent) {
        throw new Refused(`${botId} is not in its computer's last hello`)
      }
      if (!text.trim() || text.length > MAX_MESSAGE_CHARS) {
        throw new Refused(`a message is 1 to ${MAX_MESSAGE_CHARS} characters`)
      }
      const externalId = message.conversation ?? this.newConversation(botId, now)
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
        place: { kind: 'public_channel', id: TEST_CHANNEL_ID },
        text,
        context: []
      }
      const deliveryId = this.enqueue(
        externalId,
        userId,
        conversation.has_chat || starting
          ? { kind: 'send', text, asker, askedAt: now }
          : { ...startOf(bot), prompt: text, mentioned: true, asker, askedAt: now },
        now + CONNECTOR_LIMITS.requestWaitMs
      )
      return { conversation: externalId, deliveryId }
    })
  }

  /** Queues a press on an open prompt's option. */
  answer(
    press: {
      conversation: string
      userId: string
      optionId: string
      promptId?: string | undefined
    },
    now: number
  ): string {
    return this.tx(() => {
      const { conversation, userId, optionId, promptId } = press
      this.admit(this.botIdOf(conversation), userId)
      const offers = this.all<{ body: string }>(
        'SELECT body FROM prompts WHERE external_id = ? AND open = 1',
        conversation
      )
        .map(({ body }) => JSON.parse(body) as ConnectorPendingPrompt)
        .filter(
          (prompt) =>
            optionsOf(prompt).includes(optionId) && (!promptId || prompt.promptId === promptId)
        )
      const [prompt] = offers
      if (!prompt) {
        throw new Refused(`no open prompt in ${conversation} offers ${optionId}`)
      }
      // Never guess: one of them may approve another command.
      if (offers.length > 1) {
        throw new Refused(`several open prompts offer ${optionId}; name one with --prompt`)
      }
      return this.enqueue(
        conversation,
        userId,
        { kind: 'answer', promptId: prompt.promptId, optionId },
        now + CONNECTOR_LIMITS.deliveryTtlMs
      )
    })
  }

  /** Queues a stop for the running turn. */
  cancel(externalId: string, userId: string, now: number): string {
    return this.tx(() => {
      this.admit(this.botIdOf(externalId), userId)
      const turnId = this.get<Conversation>(
        'SELECT * FROM conversations WHERE external_id = ?',
        externalId
      )?.turn_id
      if (turnId == null) {
        throw new Refused(`no turn is running in ${externalId}`)
      }
      return this.enqueue(
        externalId,
        userId,
        { kind: 'cancel', turnId },
        now + CONNECTOR_LIMITS.deliveryTtlMs
      )
    })
  }

  private botIdOf(externalId: string): string {
    const row = this.get<Conversation>(
      'SELECT * FROM conversations WHERE external_id = ?',
      externalId
    )
    if (!row) {
      throw new Refused(`no conversation ${externalId}`)
    }
    return row.bot_id
  }

  /** Named as a Slack thread is, since Orca reads the workspace, channel and thread out of the id. */
  private newConversation(botId: string, now: number): string {
    const micros = String(randomBytes(4).readUInt32BE() % 1_000_000).padStart(6, '0')
    const thread = `${Math.floor(now / 1000)}.${micros}`
    const externalId = `${TEST_TEAM_ID}:${TEST_CHANNEL_ID}:${thread}:${testBotUserId(botId)}`
    this.run('INSERT INTO conversations (external_id, bot_id) VALUES (?, ?)', externalId, botId)
    return externalId
  }

  /** `at`: the place in the conversation's order a replacement takes over. */
  private enqueue(
    externalId: string,
    author: string,
    work: Record<string, unknown> & { kind: string },
    expiresAt: number,
    at?: number
  ): string {
    const seq =
      at ??
      this.get<{ next: number }>(
        'SELECT coalesce(max(seq), 0) + 1 AS next FROM deliveries WHERE external_id = ?',
        externalId
      )!.next
    const delivery = ConnectorDeliverySchema.parse({
      ...work,
      deliveryId: randomUUID(),
      seq,
      expiresAt,
      conversation: { source: 'slack', externalId }
    })
    this.run(
      `INSERT INTO deliveries (id, external_id, seq, kind, author, body, state, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, 'queued', ?)`,
      delivery.deliveryId,
      externalId,
      seq,
      delivery.kind,
      author,
      JSON.stringify(delivery),
      expiresAt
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
    bots: readonly Pick<ConnectorBot, 'id' | 'agent' | 'members'>[] | undefined
  ): number {
    return this.tx(() => {
      if (bots) {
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
        `UPDATE computers SET hello_rev = hello_rev + 1, events_seq = -1, unsettled_due = 1
         WHERE id = ? RETURNING hello_rev`,
        computerId
      )!.hello_rev
    })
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
      this.run(
        `UPDATE deliveries SET state = 'expired'
         WHERE (state = 'queued' AND expires_at <= ?) OR (state = 'leased' AND expires_at + ? <= ?)`,
        now,
        CONNECTOR_LIMITS.leasedExpiryGraceMs,
        now
      )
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
      // One conversation's deliveries go one at a time: the next once the last is received or over.
      const rows = this.all<{ id: string; body: string }>(
        `SELECT d.id, d.body FROM deliveries d ${mine}
         WHERE b.connected = 1 AND b.agent IS NOT NULL
           AND (d.state = 'queued' OR (d.state = 'leased' AND d.leased_until <= ?))
           AND NOT EXISTS (SELECT 1 FROM deliveries e WHERE e.external_id = d.external_id
             AND e.seq < d.seq AND e.state IN ('queued', 'leased'))
         ORDER BY d.rowid LIMIT ?`,
        computerId,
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
    acks: ConnectorAcksRequest['acks']
  ): ConnectorAcksRequest['acks'] | null {
    return this.tx(() => {
      if (!this.isCurrent(computerId, helloRev)) {
        return null
      }
      const applied: ConnectorAcksRequest['acks'] = []
      for (const ack of acks) {
        const delivery = this.get<{ external_id: string; body: string; author: string; state: string }>(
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
        this.settle(delivery, ack.result)
      }
      return applied
    })
  }

  private settle(
    { body, author, state }: { body: string; author: string; state: string },
    result: ConnectorDeliveryResult
  ): void {
    const delivery = JSON.parse(body) as ConnectorDelivery
    const { externalId } = delivery.conversation
    const accepted = result.outcome === 'accepted'
    const reason = result.outcome === 'refused' ? result.reason : null
    if (delivery.kind === 'start' && accepted) {
      this.run('UPDATE conversations SET has_chat = 1 WHERE external_id = ?', externalId)
    }
    // Orca doesn't report an answer it took from here, so the prompt closes on the answer's own result.
    if (delivery.kind === 'answer' && (accepted || reason === 'prompt_not_pending')) {
      this.closePrompt(externalId, delivery.promptId)
    }
    // The chat was deleted in Orca: the same words start a new one, in the same place in the order.
    if (
      delivery.kind === 'send' &&
      (reason === CHAT_GONE_REFUSAL || reason === 'external_conversation_not_found')
    ) {
      this.run(
        'UPDATE conversations SET has_chat = 0, pane_key = NULL, turn_id = NULL WHERE external_id = ?',
        externalId
      )
      const bot = this.readBot(
        this.get('SELECT * FROM bots WHERE id = ?', this.botIdOf(externalId))
      )
      if (bot?.agent && state !== 'blocked' && mayAsk(bot, author)) {
        const { text, askedAt, expiresAt, seq } = delivery
        const asker = delivery.asker && { ...delivery.asker, role: roleOf(bot, author) }
        this.enqueue(
          externalId,
          author,
          { ...startOf(bot), prompt: text, mentioned: false, asker, askedAt },
          expiresAt,
          seq
        )
      }
    }
  }

  /** False under any hello but the current one. A batch already applied changes nothing. */
  events(computerId: number, helloRev: number, seq: number, events: readonly ReadEvent[]): boolean {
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
          this.applyEvent(computerId, event)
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

  private applyEvent(computerId: number, event: ReadEvent): void {
    if (event.kind === 'snapshot') {
      for (const { externalId, paneKey, working, turnId, prompt } of event.conversations) {
        if (!this.hosts(computerId, { source: 'slack', externalId })) {
          continue
        }
        this.linked(externalId, paneKey)
        this.run(
          'UPDATE conversations SET turn_id = ? WHERE external_id = ?',
          working ? (turnId ?? null) : null,
          externalId
        )
        if (prompt !== undefined) {
          this.run('UPDATE prompts SET open = 0 WHERE external_id = ?', externalId)
        }
        if (prompt) {
          this.openPrompt(externalId, prompt)
        }
      }
      return
    }
    if (!this.hosts(computerId, event.conversation)) {
      return
    }
    const { externalId } = event.conversation
    switch (event.kind) {
      case 'linked':
        this.linked(externalId, event.paneKey)
        break
      case 'unlinked':
        // A late one for a chat already replaced leaves the new chat linked.
        this.run(
          `UPDATE conversations SET has_chat = 0, pane_key = NULL, turn_id = NULL
           WHERE external_id = ? AND (pane_key IS NULL OR pane_key = ?)`,
          externalId,
          event.paneKey
        )
        break
      case 'turn-started':
        this.linked(externalId, event.paneKey)
        this.run(
          'UPDATE conversations SET turn_id = ? WHERE external_id = ?',
          event.at,
          externalId
        )
        break
      case 'prompt':
        if (event.answered) {
          this.closePrompt(externalId, event.prompt.promptId)
        } else {
          this.openPrompt(externalId, event.prompt)
        }
        break
      case 'turn-ended':
        this.run(
          'UPDATE conversations SET turn_id = NULL WHERE external_id = ? AND turn_id <= ?',
          externalId,
          event.turnId
        )
        // stateOnly: the answer comes as a reply. local: the owner typed in Orca, which stays there.
        if (event.lastAssistantMessage && !event.stateOnly && event.origin !== 'local') {
          this.saveReply(externalId, {
            key: `turn:${event.paneKey}:${event.turnId}`,
            turnId: event.turnId,
            outcome: 'answered',
            text: event.lastAssistantMessage
          })
        }
        break
      case 'reply':
        this.saveReply(externalId, {
          key: `answer:${event.answerDeliveryId}`,
          turnId: event.turnId,
          answerDeliveryId: event.answerDeliveryId,
          outcome: event.outcome,
          text: event.prose
        })
        break
      // Sent only to a server that lists them, or nothing to keep.
      case 'acts-for':
      case 'workers':
      case 'activity':
        break
    }
  }

  private linked(externalId: string, paneKey: string): void {
    this.run(
      'UPDATE conversations SET has_chat = 1, pane_key = ? WHERE external_id = ?',
      paneKey,
      externalId
    )
  }

  private openPrompt(externalId: string, prompt: ConnectorPendingPrompt): void {
    // A question from work this conversation didn't ask for is not its people's to see.
    if (prompt.raisedBy === 'orca') {
      return
    }
    this.run(
      `INSERT INTO prompts (external_id, prompt_id, body, open) VALUES (?, ?, ?, 1)
       ON CONFLICT DO UPDATE SET body = excluded.body, open = 1`,
      externalId,
      prompt.promptId,
      JSON.stringify(prompt)
    )
  }

  private closePrompt(externalId: string, promptId: string): void {
    this.run(
      'UPDATE prompts SET open = 0 WHERE external_id = ? AND prompt_id = ?',
      externalId,
      promptId
    )
  }

  /** A message the agent posts itself; null when the conversation isn't this computer's. */
  postReply(computerId: number, reply: ConnectorReplyRequest): number | null {
    return this.tx(() =>
      this.hosts(computerId, reply.conversation)
        ? this.saveReply(reply.conversation.externalId, {
            key: `reply:${reply.replyId}`,
            turnId: reply.turnId,
            answerDeliveryId: reply.answerDeliveryId,
            outcome: 'answered',
            text: reply.text
          })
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
    }
  ): number {
    const { key, turnId, answerDeliveryId, outcome, text } = reply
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
        `INSERT INTO replies (external_id, key, turn_id, answer_delivery_id, outcome, text)
         VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
        ...([externalId, key, turnId ?? null, answerDeliveryId ?? null, outcome, text ?? null] as string[])
      )!.id
    )
  }

  // --- For the command line ---

  /** A bot's conversations, or one of them, with everything known about each. */
  show(botId: string, conversation?: string) {
    return this.all<Conversation>(
      'SELECT * FROM conversations WHERE bot_id = ? AND external_id = coalesce(nullif(?, \'\'), external_id)',
      botId,
      conversation ?? ''
    ).map(({ external_id: id, turn_id: runningTurn }) => ({
      conversation: id,
      runningTurn,
      deliveries: this.all<Record<'id' | 'kind' | 'author' | 'state', string> & { result: string | null }>(
        'SELECT id, kind, author, state, result FROM deliveries WHERE external_id = ? ORDER BY seq, rowid',
        id
      ).map((row) => ({
        ...row,
        result: row.result ? (JSON.parse(row.result) as ConnectorDeliveryResult) : null
      })),
      openPrompts: this.all<{ body: string }>(
        'SELECT body FROM prompts WHERE external_id = ? AND open = 1',
        id
      ).map(({ body }) => JSON.parse(body) as ConnectorPendingPrompt),
      replies: this.all('SELECT id, outcome, text FROM replies WHERE external_id = ? ORDER BY id', id)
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

const mayAsk = (bot: Bot, userId: string): boolean =>
  canAskBot({ ownerUserId: bot.owner, members: bot.members }, userId)

const roleOf = (bot: Bot, userId: string): ConnectorAsker['role'] =>
  userId === bot.owner ? 'owner' : 'member'

const optionsOf = (prompt: ConnectorPendingPrompt): string[] =>
  prompt.kind === 'unsupported' ? [] : prompt.options.map((option) => option.id)
