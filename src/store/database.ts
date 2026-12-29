// The one SQLite file everything is kept in. The CLI and the running server open it side by side.
import { DatabaseSync } from 'node:sqlite'

// As the first version made it; MIGRATIONS bring it up to date.
export const FIRST_SCHEMA = `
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

// Each brings a file made by an earlier version up to date, once. Only ever add to the end.
const MIGRATIONS = [
  `
ALTER TABLE computers ADD COLUMN seen_at INTEGER NOT NULL DEFAULT 0;  -- its last poll or hello
ALTER TABLE bots ADD COLUMN slack TEXT;                -- SlackApp as JSON; null: test commands only
ALTER TABLE conversations ADD COLUMN channel TEXT;     -- in Slack; null for a test conversation
ALTER TABLE conversations ADD COLUMN thread_ts TEXT;   -- null for a direct message outside threads
ALTER TABLE conversations ADD COLUMN last_ts TEXT;     -- the last message the bot was given
ALTER TABLE conversations ADD COLUMN active_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE conversations ADD COLUMN status_no INTEGER NOT NULL DEFAULT 0;  -- "Working on it" so far
ALTER TABLE conversations ADD COLUMN status_on INTEGER NOT NULL DEFAULT 0;  -- the last is still there
ALTER TABLE deliveries ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE deliveries ADD COLUMN ended TEXT;          -- how the request ended for its author
ALTER TABLE deliveries ADD COLUMN slack_ts TEXT;       -- the message that asked
ALTER TABLE deliveries ADD COLUMN reaction TEXT NOT NULL DEFAULT '';  -- the bot's on it: eyes | done
ALTER TABLE replies ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE replies ADD COLUMN detail TEXT;            -- why there is no answer
ALTER TABLE replies ADD COLUMN posted INTEGER;         -- 0 waiting | 1 posted | 2 failed; null: nowhere to
CREATE INDEX replies_waiting ON replies (id) WHERE posted = 0;
CREATE INDEX deliveries_open_requests ON deliveries (external_id)
  WHERE slack_ts IS NOT NULL AND ended IS NULL;
-- Messages Slack sent, each once: written before Slack is told, and kept to know a repeat.
CREATE TABLE slack_inbox (
  bot_id TEXT NOT NULL REFERENCES bots(id),
  channel TEXT NOT NULL,
  ts TEXT NOT NULL,
  thread_ts TEXT,
  user_id TEXT NOT NULL,
  text TEXT,                                -- null from someone who may not ask, and once handled
  mentioned INTEGER NOT NULL,
  kind TEXT NOT NULL,                       -- of channel, as Orca names it
  handled INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (bot_id, channel, ts)
) STRICT;
CREATE INDEX slack_inbox_waiting ON slack_inbox (bot_id, created_at) WHERE handled = 0;
-- Messages the bot posts, each once. A row without ts may or may not have reached Slack.
CREATE TABLE slack_posts (
  key TEXT PRIMARY KEY,                     -- reply:<id>:<part> | prompt:<id> | status:<conversation>:<no>
  external_id TEXT NOT NULL REFERENCES conversations(external_id),
  ts TEXT,
  started_at INTEGER NOT NULL
) STRICT;
CREATE INDEX slack_posts_by_conversation ON slack_posts (external_id, ts);
`,
  `
-- One row for each time a question is asked. Orca may use its id again: for other words, in another chat,
-- in a later turn. A row's words never change, and its card and its answers are its own.
ALTER TABLE prompts RENAME TO prompts_before;
CREATE TABLE prompts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  external_id TEXT NOT NULL REFERENCES conversations(external_id),
  prompt_id TEXT NOT NULL,
  pane_key TEXT,
  turn_id INTEGER,                          -- the turn that ran then, if one was known
  body TEXT NOT NULL,
  open INTEGER NOT NULL,
  closed TEXT,                              -- answered | elsewhere | gone | lost; null while open
  answered_with TEXT,                       -- what was chosen in Orca
  shown TEXT                                -- which card is in Slack; 'final' once it won't change
) STRICT;
INSERT INTO prompts (external_id, prompt_id, pane_key, turn_id, body, open)
  SELECT external_id, prompt_id, pane_key, turn_id, body, 1
  FROM prompts_before JOIN conversations USING (external_id) WHERE open = 1;
DROP TABLE prompts_before;
CREATE INDEX prompts_by_id ON prompts (external_id, prompt_id);
CREATE UNIQUE INDEX prompts_open ON prompts (external_id, prompt_id) WHERE open = 1;
ALTER TABLE deliveries ADD COLUMN prompt INTEGER;      -- of an answer: the row in prompts it is for
CREATE INDEX deliveries_by_prompt ON deliveries (prompt) WHERE prompt IS NOT NULL;
ALTER TABLE conversations ADD COLUMN status_shown TEXT NOT NULL DEFAULT '';  -- what "Working on it" says by now
-- Buttons pressed, each once: written before Slack is told, as messages are.
CREATE TABLE slack_presses (
  bot_id TEXT NOT NULL REFERENCES bots(id),
  channel TEXT NOT NULL,
  message_ts TEXT NOT NULL,
  action_ts TEXT NOT NULL,
  user_id TEXT NOT NULL,
  thread_ts TEXT,
  action TEXT NOT NULL,                     -- answer | stop
  value TEXT NOT NULL,                      -- the option's id, or the turn to stop
  handled INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (bot_id, channel, message_ts, action_ts, user_id)
) STRICT;
CREATE INDEX slack_presses_waiting ON slack_presses (bot_id, created_at) WHERE handled = 0;
`
]

// After any of them: an earlier version let others than the owner answer and stop, and didn't note which
// question an answer was for.
const TAKE_BACK = `UPDATE deliveries SET state = 'blocked', ended = 'blocked'
  WHERE kind IN ('answer', 'cancel') AND state IN ('queued', 'leased');`

export type Row = Record<string, string | number | null | Uint8Array>
type Value = string | number | null | Uint8Array

export class NewerDatabase extends Error {}

export class Database {
  private readonly db: DatabaseSync

  constructor(path: string) {
    this.db = new DatabaseSync(path)
    // secure_delete: a message deleted here is overwritten, not left in a free page.
    this.db.exec(`PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;
      PRAGMA secure_delete = ON; PRAGMA journal_size_limit = 16777216`)
    this.tx(() => {
      const { user_version: version } = this.get<{ user_version: number }>('PRAGMA user_version')!
      if (version > MIGRATIONS.length) {
        throw new NewerDatabase('a newer version of orca-connector made this database; use that one')
      }
      this.db.exec(FIRST_SCHEMA)
      // The version before this one puts its own number back on a file this one has brought up to date.
      const second = this.get(`SELECT 1 FROM pragma_table_info('prompts') WHERE name = 'pane_key'`)
      const done = Math.max(version, second ? 2 : 0)
      for (const migration of MIGRATIONS.slice(done)) {
        this.db.exec(migration)
      }
      if (!this.get(`SELECT 1 FROM pragma_table_info('bots') WHERE name = 'slack_read_to'`)) {
        // Slack's time up to which nothing was missed; null: from the next connection on. No migration, since
        // the version before this one opens no file with a higher number. It never reads this.
        this.db.exec('ALTER TABLE bots ADD COLUMN slack_read_to TEXT')
      }
      if (!this.get(`SELECT 1 FROM pragma_table_info('bots') WHERE name = 'no_test'`)) {
        // Without a Slack app it is in no workspace, rather than in the test one, where a version without this
        // column put every such bot. No migration, as above.
        this.db.exec('ALTER TABLE bots ADD COLUMN no_test INTEGER NOT NULL DEFAULT 0')
        // The workspace its owner is known in, also once it left Slack; null: whichever they connect it to.
        this.db.exec(`ALTER TABLE bots ADD COLUMN owner_team TEXT; UPDATE bots SET owner_team = slack ->> 'teamId'`)
      }
      if (!this.get(`SELECT 1 FROM pragma_table_info('conversations') WHERE name = 'person'`)) {
        // Whose direct messages it is in, known for longer than what they asked. No migration, as above.
        this.db.exec('ALTER TABLE conversations ADD COLUMN person TEXT')
      }
      if (!this.get(`SELECT 1 FROM pragma_table_info('slack_posts') WHERE name = 'part_of'`)) {
        // What an agent asked to post and where, hashed; and of a message Slack split off a post, that post's key.
        this.db.exec('ALTER TABLE slack_posts ADD COLUMN request TEXT; ALTER TABLE slack_posts ADD COLUMN part_of TEXT')
      }
      // A name can be set before the bot is registered. Older versions ignore this table.
      this.db.exec(`CREATE TABLE IF NOT EXISTS slack_bot_names (bot_id TEXT PRIMARY KEY, name TEXT NOT NULL) STRICT`)
      this.db.exec(`CREATE TABLE IF NOT EXISTS slack_app_icons (app_id TEXT PRIMARY KEY, version TEXT NOT NULL) STRICT`)
      // What this server wrote there itself, so that it never replaces what a person wrote. It has the owner's
      // name, so it goes with the bot's app, also under a version that ignores this table.
      this.db.exec(`CREATE TABLE IF NOT EXISTS slack_app_descriptions (app_id TEXT PRIMARY KEY, texts TEXT NOT NULL) STRICT;
        CREATE TRIGGER IF NOT EXISTS slack_app_left AFTER UPDATE OF slack ON bots
        WHEN OLD.slack ->> 'appId' IS NOT NEW.slack ->> 'appId' BEGIN
          DELETE FROM slack_app_descriptions WHERE app_id = OLD.slack ->> 'appId';
        END;
        CREATE TRIGGER IF NOT EXISTS slack_bot_deleted AFTER DELETE ON bots BEGIN
          DELETE FROM slack_app_descriptions WHERE app_id = OLD.slack ->> 'appId';
        END`)
      // Which computer said the last hello, as [hostName, platform, runtime], the ids of all its bots, and the
      // hash of the token it used: another token there now means another computer may take its place. Older
      // versions ignore this table. host is '' for a computer that hasn't said hello to this version yet.
      this.db.exec(`CREATE TABLE IF NOT EXISTS computer_hosts (computer_id INTEGER PRIMARY KEY, host TEXT NOT NULL,
        bots TEXT NOT NULL, token_hash BLOB) STRICT;
        INSERT OR IGNORE INTO computer_hosts SELECT id, '', '[]', token_hash FROM computers WHERE token_hash IS NOT NULL`)
      // Keep user_version unchanged so the previous server can open the same file.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS github_members (
          id INTEGER PRIMARY KEY,
          login TEXT NOT NULL,
          suspended INTEGER NOT NULL DEFAULT 0,
          check_at INTEGER,
          confirmed_at INTEGER,
          warned_at INTEGER,
          unauthorized INTEGER NOT NULL DEFAULT 0
        ) STRICT;
        CREATE TABLE IF NOT EXISTS github_orgs (login TEXT PRIMARY KEY, id INTEGER NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS github_computers (
          computer_id INTEGER PRIMARY KEY REFERENCES computers(id),
          github_id INTEGER NOT NULL REFERENCES github_members(id),
          name TEXT NOT NULL,
          suspended_hash BLOB,
          UNIQUE (github_id, name)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS computer_bot_names (
          computer_id INTEGER PRIMARY KEY REFERENCES computers(id),
          bot_names TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS computer_token_epochs (
          computer_id INTEGER PRIMARY KEY REFERENCES computers(id),
          epoch INTEGER NOT NULL
        ) STRICT;
        CREATE TRIGGER IF NOT EXISTS computer_token_changed
        AFTER UPDATE OF token_hash ON computers WHEN OLD.token_hash IS NOT NEW.token_hash BEGIN
          INSERT INTO computer_token_epochs (computer_id, epoch) VALUES (NEW.id, 1)
            ON CONFLICT (computer_id) DO UPDATE SET epoch = epoch + 1;
        END;
        CREATE TRIGGER IF NOT EXISTS github_computer_suspended
        BEFORE UPDATE OF token_hash ON computers WHEN NEW.token_hash IS NOT NULL AND EXISTS (
          SELECT 1 FROM github_computers gc JOIN github_members gm ON gm.id = gc.github_id
          WHERE gc.computer_id = NEW.id AND gm.suspended = 1
        ) BEGIN
          SELECT RAISE(ABORT, 'This computer belongs to a suspended GitHub account');
        END;
      `)
      // Also whose direct messages a version without that column took in meanwhile.
      this.db.exec(`UPDATE conversations SET person = (SELECT author FROM deliveries d
        WHERE d.external_id = conversations.external_id ORDER BY d.rowid DESC LIMIT 1)
        WHERE channel LIKE 'D%' AND person IS NULL`)
      if (version < MIGRATIONS.length) {
        this.db.exec(`${TAKE_BACK} PRAGMA user_version = ${MIGRATIONS.length}`)
      }
    })
  }

  close(): void {
    this.db.close()
  }

  /** One transaction; inside another, part of that one. */
  tx<T>(run: () => T): T {
    if (this.db.isTransaction) {
      return run()
    }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const value = run()
      this.db.exec('COMMIT')
      return value
    } catch (error) {
      if (this.db.isTransaction) {
        this.db.exec('ROLLBACK')
      }
      throw error
    }
  }

  get<T = Row>(sql: string, ...args: Value[]): T | undefined {
    return this.db.prepare(sql).get(...args) as T | undefined
  }

  all<T = Row>(sql: string, ...args: Value[]): T[] {
    return this.db.prepare(sql).all(...args) as T[]
  }

  run(sql: string, ...args: Value[]): number {
    return Number(this.db.prepare(sql).run(...args).changes)
  }

  /** Bytes in use, not counting pages freed inside the file. */
  size(): number {
    const pragma = (name: string): number => Number(Object.values(this.get(`PRAGMA ${name}`)!)[0])
    return (pragma('page_count') - pragma('freelist_count')) * pragma('page_size')
  }

  /** Past this, writes fail until something is deleted. Holds for this connection. */
  setHardLimit(bytes: number): void {
    this.get(`PRAGMA max_page_count = ${Math.ceil(bytes / 4096)}`)
  }
}
