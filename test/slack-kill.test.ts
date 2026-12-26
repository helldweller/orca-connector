// A server that dies in the middle, as a process of its own.
import assert from 'node:assert/strict'
import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { TokenFile } from '../src/slack/setup.js'
import { SlackStore } from '../src/store/slack-store.js'
import { Store } from '../src/store/store.js'
import { APP, BOT, CHANNEL, FakeSlack, TEAM } from './fake-slack.js'
import { TOKENS, until } from './slack-harness.js'

const AT = `<@${BOT}>`

test('killed with -9 while it reads a thread: all of it is asked, once, in order', { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-connector-kill-'))
  const db = join(dir, 'connector.db')
  const slack = await new FakeSlack().start()
  const store = new Store(db)
  let server: ChildProcess | undefined
  t.after(() => {
    server?.kill('SIGKILL')
    store.close()
    slack.stop()
    rmSync(dir, { recursive: true })
  })
  store.issueToken('desk')
  store.addBot('bot-1', 'desk', 'U0OWNER')
  const app = { teamId: TEAM, teamName: 'Home', appId: APP, botUserId: BOT, onlyOwner: true, channels: [CHANNEL] }
  new SlackStore(store).setApp('bot-1', app)
  store.run(`UPDATE bots SET agent = 'claude', connected = 1`)
  new TokenFile(`${db}.slack.json`).set('bot-1', TOKENS)

  const root = slack.write('U0OWNER', `${AT} root`)
  const inbox = new SlackStore(store)
  const message = { channel: CHANNEL, ts: root.ts, threadTs: null, userId: 'U0OWNER', text: 'root', mentioned: true, kind: 'private_channel' as const }
  inbox.receive('bot-1', message, Date.now())
  inbox.readUpTo('bot-1', root.ts)
  const main = fileURLToPath(new URL('../src/cli/main.js', import.meta.url))
  const serve = () => {
    server = spawn(process.execPath, [main, 'serve', '--port', '0', '--db', db], {
      stdio: 'ignore',
      env: { ...process.env, ORCA_CONNECTOR_SLACK_API: slack.url }
    })
  }
  const said = () => store.all(`SELECT coalesce(body ->> 'prompt', body ->> 'text') AS said FROM deliveries ORDER BY seq`).map((row) => row.said)
  for (const text of ['one', 'two', 'three']) {
    slack.write('U0OWNER', text, { thread_ts: root.ts })
  }
  slack.pageSize = 2
  const killed = Promise.withResolvers<void>()
  slack.meanwhile('conversations.replies', () =>
    slack.meanwhile('conversations.replies', async () => {
      server!.kill('SIGKILL')
      await once(server!, 'exit')
      killed.resolve()
    })
  )
  serve()
  await until('connected', () => slack.sockets.size > 0)
  // Kept at once, and waits for the thread.
  await slack.say('U0OWNER', 'live', { thread_ts: root.ts })
  await killed.promise
  slack.sockets.forEach((socket) => socket.terminate())
  assert.deepEqual(
    store.all(`SELECT text FROM slack_inbox WHERE handled = 0 ORDER BY ts`).map(({ text }) => text),
    ['one', 'live']
  )
  serve()
  for (let left = 1_000; left > 0 && said().length < 5; left--) {
    await sleep(10)
  }
  assert.deepEqual(said(), ['root', 'one', 'two', 'three', 'live'])
})
