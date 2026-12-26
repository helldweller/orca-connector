PRAGMA foreign_keys=OFF;
BEGIN TRANSACTION;
CREATE TABLE computers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  token_hash BLOB,                          -- SHA-256; null once revoked
  hello_rev INTEGER NOT NULL DEFAULT 0,     -- only ever grows
  events_seq INTEGER NOT NULL DEFAULT -1,   -- last event batch applied under that hello
  unsettled_due INTEGER NOT NULL DEFAULT 0  -- the first poll after a hello lists unsettled deliveries
, seen_at INTEGER NOT NULL DEFAULT 0) STRICT;
INSERT INTO computers VALUES(1,'desk',NULL,1,1,0,1798301051162);
CREATE TABLE bots (
  id TEXT PRIMARY KEY,
  computer_id INTEGER NOT NULL REFERENCES computers(id),
  owner TEXT NOT NULL,
  members TEXT NOT NULL DEFAULT '[]',       -- "Who can ask", as the computer's last hello listed it
  agent TEXT,                               -- null while the computer's last hello doesn't list the bot
  connected INTEGER NOT NULL DEFAULT 0      -- the owner finished Connect Slack in Orca
, slack TEXT) STRICT;
INSERT INTO bots VALUES('bot-1',1,'U0OWNER','[]','claude',1,'{"teamId":"T0HOME","teamName":"Home","appId":"A0BOT","botUserId":"U0BOT","onlyOwner":true,"channels":[]}');
CREATE TABLE conversations (
  external_id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id),
  has_chat INTEGER NOT NULL DEFAULT 0,      -- Orca has a chat for it: the next message is a send
  pane_key TEXT,
  turn_id INTEGER                           -- the running turn, which a stop names
, channel TEXT, thread_ts TEXT, last_ts TEXT, active_at INTEGER NOT NULL DEFAULT 0, status_no INTEGER NOT NULL DEFAULT 0, status_on INTEGER NOT NULL DEFAULT 0, status_shown TEXT NOT NULL DEFAULT '') STRICT;
INSERT INTO conversations VALUES('T0HOME:C0ROOM:1800000000.000100:U0BOT','bot-1',1,'chat:1',5,'C0ROOM','1800000000.000100','1800000000.000100',1798301051186,1,1,'working:5:chat:1');
CREATE TABLE deliveries (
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
, created_at INTEGER NOT NULL DEFAULT 0, ended TEXT, slack_ts TEXT, reaction TEXT NOT NULL DEFAULT '', prompt INTEGER) STRICT;
INSERT INTO deliveries VALUES('0000000001-0aa0aaa1-6a78-48ac-83f5-caeaba5e0106','T0HOME:C0ROOM:1800000000.000100:U0BOT',1,'start','U0OWNER','{"deliveryId":"0000000001-0aa0aaa1-6a78-48ac-83f5-caeaba5e0106","seq":1,"expiresAt":1798387451165,"conversation":{"source":"slack","externalId":"T0HOME:C0ROOM:1800000000.000100:U0BOT"},"kind":"start","agent":"claude","placeId":"WyJib3QiLCJib3QtMSJd","prompt":"may you deploy?","asker":{"userId":"U0OWNER","name":"Name of U0OWNER","role":"owner","place":{"kind":"private_channel","id":"C0ROOM"},"text":"may you deploy?","context":[],"url":"https://app.slack.com/client/T0HOME/C0ROOM/thread/C0ROOM-1800000000.000100","messageRef":"slack:T0HOME:C0ROOM:1800000000.000100:1800000000.000100"},"mentioned":true,"askedAt":1798301051165}','done',1798301081172,1798387451165,'{"outcome":"accepted"}',1798301051165,NULL,'1800000000.000100','eyes',NULL);
INSERT INTO deliveries VALUES('0000000002-f736c346-afe3-471b-93f9-e359c1c82479','T0HOME:C0ROOM:1800000000.000100:U0BOT',2,'answer','U0OWNER','{"deliveryId":"0000000002-f736c346-afe3-471b-93f9-e359c1c82479","seq":2,"expiresAt":1798301351200,"conversation":{"source":"slack","externalId":"T0HOME:C0ROOM:1800000000.000100:U0BOT"},"kind":"answer","promptId":"p","optionId":"once"}','queued',NULL,1798301351200,NULL,1798301051207,NULL,NULL,'',1);
CREATE TABLE replies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  external_id TEXT NOT NULL REFERENCES conversations(external_id),
  key TEXT NOT NULL,                        -- what a retry repeats: answer:, turn: or reply:
  turn_id INTEGER,
  answer_delivery_id TEXT,
  outcome TEXT NOT NULL,
  text TEXT, created_at INTEGER NOT NULL DEFAULT 0, detail TEXT, posted INTEGER,
  UNIQUE (external_id, key)
) STRICT;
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
INSERT INTO slack_inbox VALUES('bot-1','C0ROOM','1800000000.000100',NULL,'U0OWNER',NULL,1,'private_channel',1,1798301051158);
INSERT INTO slack_inbox VALUES('bot-1','C0ROOM','1800000001.000100','1800000000.000100','U0OWNER','and tell me',0,'private_channel',0,1798301051216);
CREATE TABLE slack_posts (
  key TEXT PRIMARY KEY,                     -- reply:<id>:<part> | prompt:<id> | status:<conversation>:<no>
  external_id TEXT NOT NULL REFERENCES conversations(external_id),
  ts TEXT,
  started_at INTEGER NOT NULL
) STRICT;
INSERT INTO slack_posts VALUES('prompt:1','T0HOME:C0ROOM:1800000000.000100:U0BOT','1798301051.191001',1798301051190);
INSERT INTO slack_posts VALUES('status:T0HOME:C0ROOM:1800000000.000100:U0BOT:1','T0HOME:C0ROOM:1800000000.000100:U0BOT','1798301051.195003',1798301051194);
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
INSERT INTO prompts VALUES(1,'T0HOME:C0ROOM:1800000000.000100:U0BOT','p','chat:1',5,'{"kind":"approval","promptId":"p","tool":"Bash","options":[{"id":"once","label":"Allow once","intent":"allow_once"}],"command":"deploy"}',1,NULL,NULL,'b9e93b5493f84fbc');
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
INSERT INTO slack_presses VALUES('bot-1','C0ROOM','1798301051.191001','1798301051.200005','U0OWNER','1800000000.000100','answer','once',1,1798301051201);
PRAGMA writable_schema=ON;
CREATE TABLE IF NOT EXISTS sqlite_sequence(name,seq);
DELETE FROM sqlite_sequence;
INSERT INTO sqlite_sequence VALUES('prompts',1);
INSERT INTO sqlite_sequence VALUES('computers',1);
CREATE INDEX deliveries_by_state ON deliveries (state, external_id, seq);
CREATE INDEX replies_by_turn ON replies (external_id, turn_id, text)
  WHERE turn_id IS NOT NULL;
CREATE INDEX replies_by_answer ON replies (external_id, answer_delivery_id, text)
  WHERE answer_delivery_id IS NOT NULL;
CREATE INDEX replies_waiting ON replies (id) WHERE posted = 0;
CREATE INDEX deliveries_open_requests ON deliveries (external_id)
  WHERE slack_ts IS NOT NULL AND ended IS NULL;
CREATE INDEX slack_inbox_waiting ON slack_inbox (bot_id, created_at) WHERE handled = 0;
CREATE INDEX slack_posts_by_conversation ON slack_posts (external_id, ts);
CREATE INDEX prompts_by_id ON prompts (external_id, prompt_id);
CREATE UNIQUE INDEX prompts_open ON prompts (external_id, prompt_id) WHERE open = 1;
CREATE INDEX deliveries_by_prompt ON deliveries (prompt) WHERE prompt IS NOT NULL;
CREATE INDEX slack_presses_waiting ON slack_presses (bot_id, created_at) WHERE handled = 0;
PRAGMA writable_schema=OFF;
PRAGMA user_version = 2;
COMMIT;
