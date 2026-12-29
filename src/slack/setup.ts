import { SecretFile } from '../store/secret-file.js'
import { Refused, type SlackApp } from '../store/store.js'
import { slackApi, SlackError, type SlackAnswer } from './api.js'
import { channelTrouble, isMember, SLACK_API, type SlackTokens } from './bot.js'
import { appOfSocket } from './socket.js'

// What each permission is for is in the README.
const NEEDED = ['app_mentions:read', 'chat:write', 'reactions:write', 'users:read']
const PER_PLACE = {
  'public channels': ['channels:history', 'channels:read'],
  'private channels': ['groups:history', 'groups:read'],
  'direct messages': ['im:history']
}
const EVENTS = {
  'public channels': 'message.channels',
  'private channels': 'message.groups',
  'direct messages': 'message.im'
}

/** Finds a bot token and an app-level token in a text, in any order. */
export function readTokenText(text: string): SlackTokens {
  const words = text.split(/[\s"'=,]+/)
  const bot = words.find((word) => word.startsWith('xoxb-'))
  const app = words.find((word) => word.startsWith('xapp-'))
  if (!bot || !app) {
    throw new Refused('give two tokens: the bot token (xoxb-…) and the app-level token (xapp-…)')
  }
  return { bot, app }
}

/** Asks Slack whose tokens these are. Refuses two of different apps, or an owner who isn't a member. */
export async function checkTokens(
  tokens: SlackTokens,
  owner: string,
  apiUrl = SLACK_API
): Promise<{ app: Omit<SlackApp, 'onlyOwner' | 'channels'>; missing: string[]; profile: SlackAnswer }> {
  return explained(async () => {
    const call = slackApi(tokens.bot, { url: apiUrl })
    const self = await call('auth.test')
    if (self.is_enterprise_install) {
      throw new Refused('install the app in one workspace, not in a whole organization')
    }
    const scopes: string[] = self.scopes ?? []
    const missing = NEEDED.filter((scope) => !scopes.includes(scope))
    if (missing.length) {
      throw new Refused(`the app lacks permissions: ${missing.join(', ')}`)
    }
    const appId = String((await call('bots.info', { bot: self.bot_id })).bot?.app_id)
    const { url } = await slackApi(tokens.app, { url: apiUrl })('apps.connections.open')
    if ((await appOfSocket(String(url))) !== appId) {
      throw new Refused('the two tokens belong to different Slack apps')
    }
    const teamId = String(self.team_id)
    const { user } = await call('users.info', { user: owner })
    if (!isMember(user ?? {}, teamId, owner)) {
      throw new Refused(`the bot's owner, ${owner}, is not a full member of ${self.team}`)
    }
    return {
      app: { teamId, teamName: String(self.team), appId, botUserId: String(self.user_id) },
      missing: Object.entries(PER_PLACE)
        .filter(([, each]) => !each.every((scope) => scopes.includes(scope)))
        .map(([place, each]) => `${place}: ${each.filter((s) => !scopes.includes(s)).join(', ')}`),
      profile: user
    }
  })
}

/**
 * Asks Slack whether the bot can work in these channels, before it is told to: in one it can't, it would
 * only stay silent. Returns warnings for what an invitation to the channel may still put right.
 */
export async function checkChannels(
  botToken: string,
  channels: readonly string[],
  apiUrl = SLACK_API
): Promise<string[]> {
  return explained(async () => {
    const call = slackApi(botToken, { url: apiUrl })
    const granted: string[] = channels.length ? ((await call('auth.test')).scopes ?? []) : []
    const permit = (channel: string, kind: keyof typeof PER_PLACE): void => {
      const lacking = PER_PLACE[kind].filter((scope) => !granted.includes(scope))
      if (lacking.length) {
        throw new Refused(
          `the bot can't work in ${channel}: for ${kind} its Slack app also needs ${lacking.join(', ')} ` +
            `and the event ${EVENTS[kind]}. Add them to the app, install it again, then repeat this`
        )
      }
    }
    const warnings: string[] = []
    for (const channel of channels) {
      if (channel === 'dm') {
        permit(channel, 'direct messages')
        continue
      }
      try {
        const { channel: info } = await call('conversations.info', { channel })
        const trouble = channelTrouble(info ?? {})
        if (trouble) {
          throw new Refused(`the bot can't work in ${channel}: it ${trouble}`)
        }
        permit(channel, info?.is_private ? 'private channels' : 'public channels')
        if (info?.is_member === false) {
          warnings.push(`the bot is not in ${channel} yet; invite it there`)
        }
      } catch (error) {
        if (!(error instanceof SlackError)) {
          throw error
        }
        if (error.code === 'channel_not_found') {
          // So it is with every private channel until the bot is invited, and with a mistyped id.
          warnings.push(`Slack shows the bot no channel ${channel}; check the id, and invite the bot there`)
          continue
        }
        if (error.code === 'missing_scope') {
          const needed = error.needed?.split(',') ?? []
          for (const kind of ['public channels', 'private channels'] as const) {
            if (needed.some((scope) => PER_PLACE[kind].includes(scope))) {
              permit(channel, kind)
            }
          }
        }
        throw error
      }
    }
    return warnings
  })
}

/** Runs a check, putting what Slack refuses in words for the command line. */
async function explained<T>(check: () => Promise<T>): Promise<T> {
  try {
    return await check()
  } catch (error) {
    if (error instanceof SlackError) {
      const needs = error.needed ? `; the app needs ${error.needed}` : ''
      throw new Refused(`Slack refused ${error.method}: ${error.code}${needs}`)
    }
    throw error
  }
}

/** A bot's Slack app that Orca had made, until its owner installs it. */
export type PendingApp = {
  computer: number
  /** The computer token that authorized this setup. Absent for apps from older servers. */
  epoch?: number
  teamId: string
  /** Whose configuration token makes the app. Only they may install it, and the bot is theirs. */
  userId: string
  /** The bot's, for the page they land on. */
  name: string
  /** The bot user's name when the Slack app was made. */
  displayName?: string
  /** The return address the app was made with. */
  redirectUri: string
  /** Null from before Slack is asked to make it until its answer is kept: there may be one or not. */
  app: { id: string; clientId: string; clientSecret: string; token: string } | null
  /** The one install link that works now: the hash of its `state`, and until when. */
  link?: { hash: string; until: number }
  /** Someone else approved the last link. */
  otherUser?: true
}
type Kept = SlackTokens | { pending: PendingApp }

const isObject = (value: unknown): value is object => typeof value === 'object' && value !== null

/** Each bot's tokens, or the app that waits to be installed. */
export class TokenFile extends SecretFile {
  constructor(path: string, keys: readonly Buffer[] = []) {
    super(path, 'Slack', keys)
  }

  read(): Record<string, SlackTokens> {
    return Object.fromEntries(
      Object.entries(this.all()).flatMap(([botId, kept]) => ('pending' in kept ? [] : [[botId, kept]]))
    )
  }

  pending(): Record<string, PendingApp> {
    return Object.fromEntries(
      Object.entries(this.all()).flatMap(([botId, kept]) => ('pending' in kept ? [[botId, kept.pending]] : []))
    )
  }

  private all(): Record<string, Kept> {
    const text = this.load()
    if (text === undefined) {
      return {}
    }
    try {
      const all: unknown = JSON.parse(text)
      if (!isObject(all) || !Object.values(all).every(isObject)) {
        throw new Error()
      }
      return all as Record<string, Kept>
    } catch {
      // The parser's own words would quote the file, and so would those about a token in place of an object.
      const remedy = this.keys.length ? 'restore it from a backup' : "delete it and add the bots' Slack apps again"
      throw new Refused(`${this.path} is damaged; ${remedy}`)
    }
  }

  set(botId: string, kept: Kept | undefined): void {
    this.save(`${JSON.stringify({ ...this.all(), [botId]: kept }, null, 2)}\n`)
  }
}
