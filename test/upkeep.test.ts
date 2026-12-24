import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { FIRST_SCHEMA } from '../src/store/database.js'
import { SlackStore } from '../src/store/slack-store.js'
import { Store } from '../src/store/store.js'
import { connectOrca, OWNER, startServer } from './harness.js'

const DAY = 24 * 60 * 60_000
const MB = 1024 * 1024

test('what is over goes after its days, what waits stays, and the thread still goes on', async (t) => {
  const server = await startServer(t)
  const orca = await connectOrca(server)
  const slack = new SlackStore(server.store)
  const { conversation } = server.ask('old question')
  const [start] = await orca.deliveries()
  await orca.accept(start!)
  await orca.answer(start!, 'old answer')
  assert.equal(slack.clean(server.now() + 6 * DAY, 7 * DAY, 500 * MB), 0)
  const waiting = server.ask('still waiting')
  server.clock.ahead += 8 * DAY
  assert.equal(slack.clean(server.now(), 7 * DAY, 500 * MB), 2)
  assert.deepEqual([server.states(conversation), server.replies(conversation)], [[], []])
  assert.deepEqual(server.states(waiting.conversation), ['start queued'])
  server.ask('and now?', conversation)
  assert.deepEqual(server.states(conversation), ['send queued'])
})

test('past its size the oldest of what is over goes first, and nothing that waits', async (t) => {
  const server = await startServer(t)
  const orca = await connectOrca(server)
  const slack = new SlackStore(server.store)
  const talks: string[] = []
  for (let i = 0; i < 10; i++) {
    talks.push(server.ask('x'.repeat(40_000)).conversation)
    const [start] = await orca.deliveries()
    await orca.accept(start!)
    server.clock.ahead += 10 * 60 * 60_000
  }
  const waiting = server.ask('w'.repeat(40_000))
  const full = server.store.size()
  assert.ok(full > 0.9 * MB)
  slack.clean(server.now(), 7 * DAY, 0.6 * MB)
  assert.ok(server.store.size() < 0.6 * MB)
  assert.deepEqual(server.states(talks[0]!), [])
  assert.deepEqual(server.states(talks[9]!), ['start done'])
  assert.deepEqual(server.states(waiting.conversation), ['start queued'])
})

test('past the hard limit nothing more is kept, and nothing breaks', async (t) => {
  const server = await startServer(t)
  await connectOrca(server)
  server.store.setHardLimit(server.store.size() + 100_000)
  assert.throws(() => {
    for (let i = 0; i < 20; i++) {
      server.ask('x'.repeat(40_000))
    }
  }, /full/)
  assert.ok(server.store.show('bot-1').length > 0)
})

test('a database of the first version is brought up to date', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-connector-old-'))
  t.after(() => rmSync(dir, { recursive: true }))
  const path = join(dir, 'old.db')
  const old = new DatabaseSync(path)
  old.exec(FIRST_SCHEMA)
  old.exec(`INSERT INTO computers (name) VALUES ('desk');
    INSERT INTO bots (id, computer_id, owner, agent, connected) VALUES ('bot-1', 1, '${OWNER}', 'claude', 1);
    INSERT INTO conversations (external_id, bot_id, has_chat) VALUES ('c', 'bot-1', 1);
    INSERT INTO replies (external_id, key, outcome, text) VALUES ('c', 'k', 'answered', 'kept')`)
  old.close()
  for (let open = 0; open < 2; open++) {
    const store = new Store(path)
    assert.equal(store.show('bot-1')[0]!.replies[0]!.text, 'kept')
    store.ask({ botId: 'bot-1', userId: OWNER, text: 'go on', conversation: 'c' }, Date.now())
    store.close()
  }
})

test('answers and stops an earlier version left are taken back, also after a step back', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-connector-back-'))
  t.after(() => rmSync(dir, { recursive: true }))
  const path = join(dir, 'back.db')
  const raw = (run: (db: DatabaseSync) => void): void => {
    const db = new DatabaseSync(path)
    run(db)
    db.close()
  }
  const add = (id: string, kind: string, author = OWNER) => `INSERT INTO deliveries
    (id, external_id, seq, kind, author, body, state, expires_at)
    VALUES ('${id}', 'c', 1, '${kind}', '${author}', '{"promptId":"p","turnId":5}', 'queued', ${Date.now() + DAY});`
  const states = (store: Store) =>
    store.show('bot-1')[0]!.deliveries.map(({ id, state }) => `${id} ${state}`).sort()
  const ask = `INSERT INTO prompts (external_id, prompt_id, body, open)
    VALUES ('c', 'p', '{"kind":"approval","promptId":"p","options":[{"id":"once"}]}', 1)
    ON CONFLICT DO UPDATE SET body = excluded.body, open = 1;`
  raw((db) =>
    db.exec(`${FIRST_SCHEMA}
      INSERT INTO computers (name) VALUES ('desk');
      INSERT INTO bots (id, computer_id, owner, agent, connected) VALUES ('bot-1', 1, '${OWNER}', 'claude', 1);
      INSERT INTO conversations (external_id, bot_id, has_chat, turn_id) VALUES ('c', 'bot-1', 1, 5);
      ${ask} ${add('a1', 'answer')} ${add('a2', 'answer')} ${add('a3', 'answer', 'U0MEMBER')}
      ${add('stop', 'cancel')} ${add('words', 'send')}`)
  )
  const left = ['a1 blocked', 'a2 blocked', 'a3 blocked', 'stop blocked', 'words queued']
  let store = new Store(path)
  assert.deepEqual(states(store), left)
  // The question is still open, and can be answered by the rules of this version.
  store.answer({ conversation: 'c', userId: OWNER, optionId: 'once' }, Date.now())
  store.close()
  // The version before opened the file again and put its own number on it.
  raw((db) => db.exec(`PRAGMA user_version = 1; DELETE FROM deliveries WHERE id NOT IN ('a1', 'a2', 'a3', 'stop', 'words');
    ${ask} ${add('b1', 'answer', 'U0MEMBER')}`))
  store = new Store(path)
  assert.deepEqual(states(store), [...left.slice(0, 3), 'b1 blocked', ...left.slice(3)])
  assert.equal(store.show('bot-1')[0]!.openPrompts.length, 1)
  store.close()
  // One made by a later version isn't touched.
  raw((db) => db.exec('PRAGMA user_version = 99'))
  assert.throws(() => new Store(path), /newer version/)
  raw((db) => assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 99))
})
