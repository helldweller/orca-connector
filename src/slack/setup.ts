import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { Refused, type SlackApp } from '../store/store.js'
import { slackApi, SlackError } from './api.js'
import { isMember, SLACK_API, type SlackTokens } from './bot.js'
import { appOfSocket } from './socket.js'

// What each permission is for is in the README.
const NEEDED = ['app_mentions:read', 'chat:write', 'reactions:write', 'users:read']
const PER_PLACE = {
  'public channels': ['channels:history', 'channels:read'],
  'private channels': ['groups:history', 'groups:read'],
  'direct messages': ['im:history']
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
): Promise<{ app: Omit<SlackApp, 'onlyOwner' | 'channels'>; missing: string[] }> {
  try {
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
        .map(([place, each]) => `${place}: ${each.filter((s) => !scopes.includes(s)).join(', ')}`)
    }
  } catch (error) {
    if (error instanceof SlackError) {
      throw new Refused(`Slack refused ${error.method}: ${error.code}`)
    }
    throw error
  }
}

/** The tokens, by bot id, in a file only its owner may read. */
export class TokenFile {
  constructor(private readonly path: string) {}

  read(): Record<string, SlackTokens> {
    if (!existsSync(this.path)) {
      return {}
    }
    chmodSync(this.path, 0o600)
    try {
      return JSON.parse(readFileSync(this.path, 'utf8')) as Record<string, SlackTokens>
    } catch {
      // The parser's own words would quote the file.
      throw new Refused(`${this.path} is damaged; delete it and add the bots' Slack apps again`)
    }
  }

  set(botId: string, tokens: SlackTokens | undefined): void {
    const all = { ...this.read(), [botId]: tokens }
    const next = `${this.path}.new`
    writeFileSync(next, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 })
    chmodSync(next, 0o600)
    renameSync(next, this.path)
  }
}
