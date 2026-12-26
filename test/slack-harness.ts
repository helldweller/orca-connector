import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { SlackBot, type SlackBotOptions } from '../src/slack/bot.js'
import { SlackStore } from '../src/store/slack-store.js'
import type { SlackApp } from '../src/store/store.js'
import { FakeOrca, type Delivery } from './fake-orca.js'
import { APP, BOT, FakeSlack, TEAM } from './fake-slack.js'
import { startServer } from './harness.js'

export const TOKENS = { bot: 'xoxb-secret-bot', app: 'xapp-secret-app' }

export async function until(what: string, done: () => boolean): Promise<void> {
  for (let left = 400; left > 0; left--) {
    if (done()) {
      return
    }
    await sleep(10)
  }
  assert.fail(`never: ${what}`)
}

/** Orca, this server and Slack, with bot-1 connected in all three. */
export async function startSlack(
  t: TestContext,
  options: { members?: string[]; app?: Partial<SlackApp>; bot?: Partial<SlackBotOptions> } = {}
) {
  const slack = await new FakeSlack().start()
  t.after(() => slack.stop())
  let bot: SlackBot | undefined
  const server = await startServer(t, { slackBot: () => bot })
  slack.now = server.now
  const app = { teamId: TEAM, teamName: 'Home', appId: APP, botUserId: BOT, onlyOwner: false, channels: [], ...options.app }
  new SlackStore(server.store).setApp('bot-1', app)
  const orca = new FakeOrca(server.origin, server.token, [{ id: 'bot-1', members: options.members ?? [] }])
  await orca.hello()
  const connected = await orca.call('POST', '/v1/connector/bots/bot-1/slack/apps', { v: 1, teamId: TEAM }, {
    safeParse: () => ({ success: true, data: null })
  })
  assert.ok(connected.ok)
  const startBot = async () => {
    bot = new SlackBot({
      store: server.store,
      botId: 'bot-1',
      tokens: TOKENS,
      log: (event, facts) => server.logs.push(JSON.stringify({ event, ...facts })),
      now: server.now,
      apiUrl: slack.url,
      tickMs: 5,
      paceMs: 0,
      landMs: 50,
      backoffMs: 20,
      readMs: 5,
      ...options.bot
    })
    bot.start()
    await until('connected', () => slack.sockets.size > 0)
  }
  await startBot()
  // A stop before this would leave the bot as new as it was.
  await until('noted', () => server.store.bot('bot-1')!.readTo !== null)
  t.after(() => bot!.stop())
  /** The bot's next work, as Orca gets it. */
  const next = async (): Promise<Delivery> => {
    for (let left = 40; left > 0; left--) {
      const [delivery] = await orca.deliveries()
      if (delivery) {
        return delivery
      }
    }
    return assert.fail('no delivery came')
  }
  return {
    slack,
    server,
    orca,
    next,
    stopBot: () => bot!.stop(),
    startBot,
    /** Long enough for anything that was going to happen. */
    settle: () => sleep(120),
    limits: (limits: Pick<SlackApp, 'onlyOwner' | 'channels'>) =>
      new SlackStore(server.store).setLimits('bot-1', limits)
  }
}

export const asker = (delivery: Delivery) =>
  delivery.asker as {
    userId: string
    role: string
    name?: string
    text: string
    place: { kind: string; id: string }
    context: { kind: string; userId?: string; text?: string; name?: string }[]
  }
