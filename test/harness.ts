import { mkdtempSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { createConnectorServer } from '../src/host/server.js'
import type { SlackBot } from '../src/slack/bot.js'
import { Store, TEST_TEAM_ID } from '../src/store/store.js'
import { FakeOrca } from './fake-orca.js'

export const OWNER = 'U0OWNER'
export const MEMBER = 'U0MEMBER'
export const STRANGER = 'U0STRANGER'

/** A server on a free port with one computer, "desk", that hosts bot-1, and a clock tests can move. */
export async function startServer(t: TestContext, options: { holdMs?: number; slackBot?: (botId: string) => SlackBot | undefined } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'orca-connector-'))
  const path = join(dir, 'test.db')
  const clock = { ahead: 0 }
  const logs: string[] = []
  const now = (): number => Date.now() + clock.ahead
  const start = async () => {
    const store = new Store(path)
    const { server, stop } = createConnectorServer({
      store,
      now,
      log: (event, facts) => logs.push(JSON.stringify({ event, ...facts })),
      publicUrl: () => 'https://connector.example.net',
      ...(options.slackBot ? { slackBot: options.slackBot } : {}),
      holdMs: options.holdMs ?? 150,
      tickMs: 10
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    return { store, server, stop, origin }
  }
  let running = await start()
  const token = running.store.issueToken('desk')
  running.store.addBot('bot-1', 'desk', OWNER)
  const context = {
    clock,
    logs,
    now,
    token,
    get store() {
      return running.store
    },
    get origin() {
      return running.origin
    },
    stop: () => running.stop(),
    /** Drops every connection, as a crash does, and starts again on the same file. */
    crash: async (): Promise<void> => {
      running.server.closeAllConnections()
      await running.stop()
      running.store.close()
      running = await start()
    },
    ask: (text: string, conversation?: string, userId = OWNER) =>
      running.store.ask({ botId: 'bot-1', userId, text, conversation }, now()),
    replies: (conversation: string) =>
      running.store.show('bot-1', conversation)[0]!.replies.map(({ text }) => text),
    states: (conversation: string) =>
      running.store.show('bot-1', conversation)[0]!.deliveries.map(
        ({ kind, state }) => `${kind} ${state}`
      )
  }
  t.after(async () => {
    running.server.closeAllConnections()
    await running.stop()
    running.store.close()
    rmSync(dir, { recursive: true })
  })
  return context
}

/** An Orca that has finished Connect Slack for bot-1 and said hello. */
export async function connectOrca(
  server: { origin: string; token: string },
  members: string[] = []
): Promise<FakeOrca> {
  const orca = new FakeOrca(server.origin, server.token, [{ id: 'bot-1', members }])
  await orca.hello()
  await fetch(`${server.origin}/v1/connector/bots/bot-1/slack/apps`, {
    method: 'POST',
    headers: { authorization: `Bearer ${server.token}` },
    body: JSON.stringify({ v: 1, teamId: TEST_TEAM_ID })
  })
  return orca
}
