// Connect Slack in Orca, without anyone pasting a bot's tokens: the owner's configuration token makes the
// bot's Slack app, their approval installs it, and the bot starts at once.
import { createHash, randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { ConnectorBot } from '../contract/hello-messages.js'
import { ConnectorBotSlackAppRequestSchema } from '../contract/slack-bot-messages.js'
import { CALLBACK_PATH, INVALID, NO_CONTENT, refusal, UNKNOWN_BOT, type Answer, type Log } from '../host/server.js'
import { SlackStore } from '../store/slack-store.js'
import { Refused, TEST_TEAM_ID, type Bot, type Store } from '../store/store.js'
import { slackApi, SlackError, type SlackCall } from './api.js'
import type { AvatarUpload } from './avatar.js'
import { namesOf, SLACK_API, type SlackTokens } from './bot.js'
import { appDescription, readManifest, shortName, slackBotName, unescaped } from './manifest.js'
import { checkTokens, type PendingApp, type TokenFile } from './setup.js'

const GRANTS = '/v1/connector/slack/grants'
// Slack's own life of the token a configuration refresh token is exchanged for.
const GRANT_MS = 12 * 60 * 60_000
const LINK_MS = 30 * 60_000
// Wrong or used links opened in a minute. Slack is asked only for a right one, which works once.
const MAX_WRONG = 30
const WRONG_MS = 60_000
// Of these it says that making the app failed, not whether there is one now.
const MADE_IN_PART = new Set([
  'failed_adding_collaborator',
  'failed_datastore_operation',
  'failed_generating_app_token'
])
const MAX_REFUSAL = 480
const SET_ICON = 'apps.icon.set'
const MAX_ATTEMPTS = 3
// How long an owner's name is taken as read, and a description as seen to.
const DESCRIBED_MS = 60 * 60_000

const GrantRequest = z.object({ v: z.literal(1), refreshToken: z.string().trim().max(2048).regex(/^xoxe-[\w.-]+$/) })
const Rotated = z.object({
  token: z.string().min(1),
  team_id: z.string().regex(/^[TE][A-Z0-9]{1,31}$/),
  user_id: z.string().regex(/^[UW][A-Z0-9]{1,31}$/)
})
const MadeApp = z.object({
  app_id: z.string().min(1),
  app_token: z.string().startsWith('xapp-'),
  credentials: z.object({ client_id: z.string().min(1), client_secret: z.string().min(1) })
})
const Exported = z.object({
  manifest: z.looseObject({ display_information: z.looseObject({ description: z.string().nullish() }) })
})
const Installed = z.object({
  access_token: z.string().startsWith('xoxb-'),
  app_id: z.string(),
  team: z.object({ id: z.string() }),
  authed_user: z.object({ id: z.string() })
})

type ListedBot = Pick<ConnectorBot, 'id' | 'agent' | 'members' | 'name' | 'botPurpose'>
type Page = { status: number; html: string }
type Grant = {
  computer: number
  teamId: string
  epoch: number
  token: string
  userId: string
  until: number
  /** By bot. */
  descriptions: Map<string, Description>
}
const TOKEN_CHANGED = refusal(401, 'invalid_token')
/** `attempts` were made with `grant`, and none is left once one worked; null: none was live at the last look. */
type Avatar = AvatarUpload & { computer: number; attempts: number; grant?: Grant | null }
/** The last look at a bot's description. `from`: what it is made from beside the owner's name. */
type Description = { from: { appId: string; owner: string; purpose: string | undefined }; at: number; attempts: number }
type Step = { botId: string; grant: Grant; tried: { attempts: number }; run: (call: SlackCall) => Promise<void> }

export type SlackConnectOptions = {
  store: Store
  tokenFile: TokenFile
  log: Log
  /** Where a browser reaches this server. */
  publicUrl: () => string
  startBot: (botId: string, tokens: SlackTokens) => void
  stopBot: (botId: string) => Promise<void>
  apiUrl?: string
  now?: () => number
  /** How long icons and descriptions wait after a call that may not have reached Slack, and descriptions
   *  after each update: Slack takes about one a minute with a configuration token. */
  pauseMs?: number
}

export class SlackConnect {
  private readonly manifest = readManifest()
  private readonly slack: SlackStore
  private readonly apiUrl: string
  private readonly now: () => number
  private readonly pauseMs: number
  /** By computer and workspace. In memory only: a restart asks the owner for a token again. */
  private readonly grants = new Map<string, Grant>()
  /** Each bot's last picture, also once it is set: the bot may get another app. In memory only. */
  private readonly avatars = new Map<string, Avatar>()
  /** What owners are called, by workspace and person. */
  private readonly names = new Map<string, { names: string[]; at: number }>()
  /** By what is set and workspace, which takes one at a time. */
  private readonly queues = new Map<string, { busy: boolean; pausedUntil: number }>()
  private readonly stopping = new AbortController()
  private readonly lists = new Map<number, readonly ListedBot[]>()
  /** The last step under way for a bot; the next one waits for it. */
  private readonly turns = new Map<string, Promise<unknown>>()
  private readonly making = new Set<string>()
  /** Requests for an app under way, by computer, bot and workspace. */
  private readonly asked = new Map<string, Promise<Answer | undefined>>()
  private wrong = { since: 0, count: 0 }

  constructor(private readonly options: SlackConnectOptions) {
    this.slack = new SlackStore(options.store)
    this.apiUrl = options.apiUrl ?? SLACK_API
    this.now = options.now ?? Date.now
    this.pauseMs = options.pauseMs ?? 60_000
  }

  /** The bots of a computer's last hello. Every computer says one after this server starts. */
  listed(computer: number, bots: readonly ListedBot[]): void {
    this.lists.set(computer, bots)
    for (const [botId, avatar] of this.avatars) {
      if (avatar.computer === computer && !bots.some(({ id }) => id === botId)) {
        this.avatars.delete(botId)
      }
    }
    for (const grant of this.grants.values()) {
      if (grant.computer === computer) {
        void this.work('description', grant.teamId)
      }
    }
  }

  async unlist(computer: number, botIds: readonly string[]): Promise<void> {
    this.listed(computer, [])
    this.lists.delete(computer)
    // The CLI clears the app in SQLite but the running server can still have its socket.
    await Promise.all(botIds.map((id) => this.options.stopBot(id)))
  }

  /** Takes the picture at once. Slack and grant renewal can take longer than Orca's request. */
  setAvatar(computer: number, bot: Bot, picture: AvatarUpload): void {
    this.avatars.set(bot.id, { ...picture, computer, attempts: 0 })
    if (bot.slack) {
      void this.work('icon', bot.slack.teamId)
    }
  }

  /** Orca sends a picture once, so the app a bot has from now on gets the last one. */
  connected(computer: number, botId: string): void {
    const bot = this.options.store.botOf(computer, botId)
    if (bot?.slack) {
      void this.work('description', bot.slack.teamId)
    }
    const avatar = this.avatars.get(botId)
    if (bot && avatar?.computer === computer) {
      this.setAvatar(computer, bot, avatar)
    }
  }

  stop(): void {
    this.stopping.abort()
  }

  private queue(what: 'icon' | 'description', teamId: string) {
    const key = `${what}:${teamId}`
    const queue = this.queues.get(key) ?? { busy: false, pausedUntil: 0 }
    this.queues.set(key, queue)
    return queue
  }

  /** Sets what is left to set in a workspace, unless that is under way. */
  private async work(what: 'icon' | 'description', teamId: string): Promise<void> {
    const { signal } = this.stopping
    const queue = this.queue(what, teamId)
    if (queue.busy) {
      return
    }
    const { log } = this.options
    const next = () => (what === 'icon' ? this.nextIcon(teamId) : this.nextDescription(teamId))
    queue.busy = true
    try {
      for (let step; !signal.aborted && (step = next()); ) {
        const pause = queue.pausedUntil - performance.now()
        if (pause > 0) {
          await sleep(pause, undefined, { signal, ref: false })
          continue
        }
        const { botId, grant, tried, run } = step
        try {
          tried.attempts++
          await run(slackApi(grant.token, { url: this.apiUrl, signal }))
          tried.attempts = MAX_ATTEMPTS
        } catch (error) {
          if (signal.aborted) return
          if (!(error instanceof SlackError)) throw error
          log('slack-error', { bot: botId, ...error.facts })
          if (error.unsure || error.retryMs) {
            queue.pausedUntil = performance.now() + (error.retryMs || this.pauseMs)
          } else {
            // The same call would be refused again. The next grant may do better.
            tried.attempts = MAX_ATTEMPTS
          }
          // Any other refusal says nothing about whether the grant can make apps.
          const key = `${grant.computer}:${teamId}`
          if ((error.code === 'token_expired' || error.code === 'token_revoked') && this.grants.get(key) === grant) {
            this.grants.delete(key)
          }
        }
      }
    } catch {
      if (!signal.aborted) log(`slack-${what}-error`, { team: teamId })
    } finally {
      queue.busy = false
    }
  }

  /** A picture its bot's app in this workspace lacks, with a grant that may still set it. */
  private nextIcon(teamId: string): Step | undefined {
    const { store, log } = this.options
    for (const [botId, avatar] of this.avatars) {
      const { computer, version } = avatar
      const bot = store.botOf(computer, botId)
      if (!bot?.connected || bot.slack?.teamId !== teamId || this.slack.iconVersion(bot.slack.appId) === version) {
        continue
      }
      const grant = this.grantOf(computer, teamId) ?? null
      if (avatar.grant !== grant) {
        avatar.grant = grant
        avatar.attempts = 0
        if (!grant) {
          log('slack-icon-waiting', { computer, bot: botId, team: teamId, reason: 'no_live_configuration_token' })
        }
      }
      if (grant && avatar.attempts < MAX_ATTEMPTS) {
        const { appId } = bot.slack
        const run = async (call: SlackCall) => {
          const form = new FormData()
          form.set('app_id', appId)
          form.set('file', new Blob([avatar.png], { type: 'image/png' }), 'avatar.png')
          // Until Slack answers, the app may have either picture.
          this.slack.setIconVersion(appId, '')
          await call(SET_ICON, form)
          if (this.stopping.signal.aborted || store.tokenEpoch(computer) !== grant.epoch) return
          this.slack.setIconVersion(appId, version)
          log('slack-icon-set', { computer, bot: botId, app: appId })
        }
        return { botId, grant, tried: avatar, run }
      }
    }
    return undefined
  }

  /** A bot whose description wasn't seen to with this grant of late, or was made from something else. */
  private nextDescription(teamId: string): Step | undefined {
    for (const grant of this.grants.values()) {
      for (const { id: botId } of (grant.teamId === teamId && this.lists.get(grant.computer)) || []) {
        const from = this.describedFrom(grant, botId)
        if (!from) {
          continue
        }
        let tried = grant.descriptions.get(botId)
        if (!tried || !isDeepStrictEqual(tried.from, from) || this.now() - tried.at >= DESCRIBED_MS) {
          tried = { from, at: this.now(), attempts: 0 }
          grant.descriptions.set(botId, tried)
        }
        if (tried.attempts < MAX_ATTEMPTS) {
          return { botId, grant, tried, run: (call) => this.setDescription(call, grant, botId, from) }
        }
      }
    }
    return undefined
  }

  /** Undefined while the bot's description can't be set with this grant. */
  private describedFrom(grant: Grant, botId: string): Description['from'] | undefined {
    const { computer, teamId } = grant
    const bot = this.options.store.botOf(computer, botId)
    const listed = this.lists.get(computer)?.find(({ id }) => id === botId)
    return listed && bot?.connected && bot.slack?.teamId === teamId && this.grantOf(computer, teamId) === grant
      ? { appId: bot.slack.appId, owner: bot.owner, purpose: listed.botPurpose }
      : undefined
  }

  /** Writes whose a bot is and what for into its app's manifest, unless a person wrote something there. */
  private async setDescription(call: SlackCall, grant: Grant, botId: string, from: Description['from']): Promise<void> {
    const { signal } = this.stopping
    const { appId, owner, purpose } = from
    const over = () => signal.aborted || !isDeepStrictEqual(this.describedFrom(grant, botId), from)
    const text = appDescription(await this.namesOfOwner(grant.teamId, owner, botId), purpose)
    if (!text || over()) return
    const ours = this.slack.descriptions(appId)
    if (ours.length === 1 && ours[0] === text) return
    const exported = Exported.safeParse(await call('apps.manifest.export', { app_id: appId }))
    if (!exported.success) {
      throw new SlackError('apps.manifest.export', 'unreadable', false)
    }
    if (over()) return
    const { manifest } = exported.data
    const { display_information: display } = manifest
    const there = unescaped(display.description ?? '').trim()
    if (there !== text) {
      if (there && !ours.includes(there)) return
      // Until Slack answers, the app may have either one.
      this.slack.setDescriptions(appId, [there, text])
      this.queue('description', grant.teamId).pausedUntil = performance.now() + this.pauseMs
      const changed = { ...manifest, display_information: { ...display, description: text } }
      try {
        await call('apps.manifest.update', { app_id: appId, manifest: JSON.stringify(changed) })
      } catch (error) {
        if (!signal.aborted && error instanceof SlackError && !error.unsure) {
          this.slack.setDescriptions(appId, ours)
        }
        throw error
      }
      if (signal.aborted) return
      this.options.log('slack-description-set', { computer: grant.computer, bot: botId, app: appId })
    }
    this.slack.setDescriptions(appId, [text])
  }

  /** None when Slack doesn't say. That is about this bot's own token, so the other bots don't wait for it. */
  private async namesOfOwner(teamId: string, owner: string, botId: string): Promise<string[]> {
    const key = `${teamId}:${owner}`
    const known = this.names.get(key)
    if (known && this.now() - known.at < DESCRIBED_MS) {
      return known.names
    }
    const token = this.options.tokenFile.read()[botId]?.bot
    if (!token) return []
    try {
      const call = slackApi(token, { url: this.apiUrl, signal: this.stopping.signal })
      const names = namesOf((await call('users.info', { user: owner })).user ?? {})
      this.names.set(key, { names, at: this.now() })
      return names
    } catch (error) {
      if (!(error instanceof SlackError)) throw error
      if (!this.stopping.signal.aborted) this.options.log('slack-error', { bot: botId, ...error.facts })
      return []
    }
  }

  /**
   * Puts right what a server that died between the database and the token file left behind. Whoever changes
   * both here writes the database first. For the start of the server: no step may be under way.
   */
  settle(): void {
    const { store, tokenFile, log } = this.options
    store.tx(() => {
      for (const botId of Object.keys(tokenFile.read())) {
        if (!store.bot(botId)?.slack) {
          // It was being removed.
          tokenFile.set(botId, undefined)
          log('settled', { bot: botId, step: 'removed' })
        }
      }
      for (const [botId, pending] of Object.entries(tokenFile.pending())) {
        if (pending.app && !pending.link && pending.app.id === store.bot(botId)?.slack?.appId) {
          // This install was interrupted after the database write. The owner can approve it again.
          this.slack.removeApp(botId, true)
          log('settled', { bot: botId, step: 'not_installed' })
        }
      }
    })
  }

  /** Credential lookups reject stale entries immediately, including while a separate CLI runs.
   *  Upkeep also removes obsolete grants and pending app credentials nobody asked for again. */
  forgetOldCredentials(): void {
    const { store, tokenFile } = this.options
    for (const [key, grant] of this.grants) {
      if (store.tokenEpoch(grant.computer) !== grant.epoch) this.grants.delete(key)
    }
    for (const avatar of this.avatars.values()) {
      if (avatar.grant && store.tokenEpoch(avatar.computer) !== avatar.grant.epoch) delete avatar.grant
    }
    store.tx(() => {
      for (const [botId, pending] of Object.entries(tokenFile.pending())) {
        if (!this.pendingCurrent(pending)) tokenFile.set(botId, undefined)
      }
    })
  }

  private grantOf(computer: number, teamId: string): Grant | undefined {
    const key = `${computer}:${teamId}`
    const grant = this.grants.get(key)
    if (grant && this.options.store.tokenEpoch(computer) === grant.epoch) {
      return grant.until > this.now() ? grant : undefined
    }
    if (grant) this.grants.delete(key)
  }

  /** Answers what belongs to connecting a bot from here; undefined leaves the call to the server's own routes.
   *  `botId` is never another computer's bot. */
  async answer(
    computer: number,
    epoch: number,
    botId: string | undefined,
    route: string,
    query: URLSearchParams,
    body: unknown
  ): Promise<Answer | undefined> {
    if (botId === undefined) {
      if (route === `POST ${GRANTS}`) {
        return this.saveGrant(computer, epoch, body)
      }
      if (route.startsWith(`DELETE ${GRANTS}/`)) {
        this.grants.delete(`${computer}:${route.slice(`DELETE ${GRANTS}/`.length)}`)
        return NO_CONTENT
      }
      return undefined
    }
    switch (route) {
      case 'GET slack':
        return this.state(computer, botId, query.get('team'))
      case 'POST slack/apps': {
        const asked = ConnectorBotSlackAppRequestSchema.safeParse(body)
        return asked.success ? this.setUpOnce(computer, epoch, botId, asked.data.teamId) : INVALID
      }
      case 'DELETE slack':
        return this.inTurn(botId, () => this.remove(computer, epoch, botId, query.get('team')))
      default:
        return undefined
    }
  }

  private async saveGrant(computer: number, epoch: number, body: unknown): Promise<Answer> {
    const asked = GrantRequest.safeParse(body)
    if (!asked.success) {
      return INVALID
    }
    const { log } = this.options
    const method = 'tooling.tokens.rotate'
    try {
      const call = slackApi(null, { url: this.apiUrl })
      const rotated = Rotated.safeParse(await call(method, { refresh_token: asked.data.refreshToken }))
      if (!rotated.success) {
        throw new SlackError(method, 'unreadable', true)
      }
      const { token, team_id: teamId, user_id: userId } = rotated.data
      const key = `${computer}:${teamId}`
      if (this.options.store.tokenEpoch(computer) !== epoch) return TOKEN_CHANGED
      const until = this.now() + GRANT_MS
      this.grants.set(key, { computer, teamId, epoch, token, userId, until, descriptions: new Map() })
      setTimeout(() => this.grants.get(key)?.until === until && this.grants.delete(key), GRANT_MS).unref()
      log('slack-grant', { computer, team: teamId })
      void this.work('icon', teamId)
      void this.work('description', teamId)
      return { status: 200, body: { teamId } }
    } catch (error) {
      if (error instanceof SlackError && (error.badToken || error.code === 'invalid_refresh_token')) {
        log('slack-error', error.facts)
        return refusal(409, 'grant_expired')
      }
      throw error
    }
  }

  /** The app that waits for its install, if this computer began it. */
  private pendingOf(computer: number, botId: string): PendingApp | undefined {
    const pending = this.options.tokenFile.pending()[botId]
    return pending?.computer === computer && this.pendingCurrent(pending) ? pending : undefined
  }

  private pendingCurrent(pending: PendingApp): boolean {
    return this.options.store.tokenEpoch(pending.computer) === (pending.epoch ?? 0)
  }

  private state(computer: number, botId: string, team: string | null): Answer | undefined {
    const bot = this.options.store.botOf(computer, botId)
    const pending = this.pendingOf(computer, botId)
    if (bot?.slack || (bot && inTest(bot) && !pending)) {
      return undefined
    }
    const answer = (body: object): Answer => ({ status: 200, body })
    if (!pending || (team && team !== pending.teamId) || (!pending.app && this.making.has(botId))) {
      return answer({ state: 'not_created' })
    }
    const { teamId, app, otherUser } = pending
    return answer(
      app
        ? { state: 'created', teamId, appId: app.id, ...(otherUser ? { oauthFailure: 'other_user' } : {}) }
        : { state: 'uncertain', teamId }
    )
  }

  /** One that comes while another is under way gets the same answer. It was sent before the owner could learn
   *  that Slack may have made an app already, so it must not make the next one. */
  private setUpOnce(computer: number, epoch: number, botId: string, teamId: string): Promise<Answer | undefined> {
    const key = JSON.stringify([computer, epoch, botId, teamId])
    const before = this.asked.get(key)
    if (before) {
      return before
    }
    const mine = this.inTurn(botId, () => this.setUp(computer, epoch, botId, teamId)).finally(() => this.asked.delete(key))
    this.asked.set(key, mine)
    return mine
  }

  private async setUp(computer: number, epoch: number, botId: string, teamId: string): Promise<Answer | undefined> {
    const { store, log } = this.options
    if (store.tokenEpoch(computer) !== epoch) return TOKEN_CHANGED
    const bot = store.bot(botId)
    let pending = this.pendingOf(computer, botId)
    if (bot?.slack || (bot && inTest(bot) && !pending) || teamId === TEST_TEAM_ID) {
      return undefined
    }
    if (pending && !store.mayConnect(botId, pending.teamId, pending.userId)) {
      // Whoever had it made can't install it any more. It is of no use to the one who can.
      pending = undefined
    }
    if (pending && pending.teamId !== teamId) {
      return refusal(409, 'wrong_workspace')
    }
    const redirectUri = this.redirectUri()
    if (pending?.app && pending.redirectUri === redirectUri) {
      return this.newLink(botId, pending, epoch)
    }
    const listed = this.lists.get(computer)?.find(({ id }) => id === botId)
    if (!listed) {
      return UNKNOWN_BOT
    }
    const grant = this.grantOf(computer, teamId)
    if (!grant || grant.epoch !== epoch) {
      return refusal(409, 'grant_expired')
    }
    // Also one that is refused: once `bot add` allows it, Orca goes straight to the token.
    if (!store.takeIn(computer, listed)) {
      return UNKNOWN_BOT
    }
    if (!store.mayConnect(botId, teamId, grant.userId)) {
      // So that Orca asks for a token the next time, which may be the right person's.
      this.grants.delete(`${computer}:${teamId}`)
      log('slack-owner-refused', { computer, bot: botId, team: teamId, user: grant.userId })
      return { status: 409, body: { error: 'slack_refused', message: notTheirs(botId, grant.userId) } }
    }
    const call = slackApi(grant.token, { url: this.apiUrl })
    try {
      if (pending?.app) {
        try {
          // This server's address changed, and Slack returns people only to one the app has.
          const manifest = this.manifest.of(pending.name, redirectUri, pending.displayName ?? pending.name)
          this.queue('description', teamId).pausedUntil = performance.now() + this.pauseMs
          await call('apps.manifest.update', { app_id: pending.app.id, manifest })
          return this.newLink(botId, { ...pending, redirectUri }, epoch)
        } catch (error) {
          const gone = error instanceof SlackError && error.code === 'app_not_found' && grant.userId === pending.userId
          if (!gone) {
            throw error
          }
        }
      }
      const displayName = this.slack.botName(botId) ?? slackBotName(listed.name)
      const manifest = this.manifest.of(listed.name, redirectUri, displayName)
      return await this.make(computer, epoch, listed, { teamId, userId: grant.userId, redirectUri, displayName }, pending, () =>
        call('apps.manifest.create', { manifest, generate_app_token: true })
      )
    } catch (error) {
      if (!(error instanceof SlackError)) {
        throw error
      }
      if (error.badToken) {
        this.grants.delete(`${computer}:${teamId}`)
        log('slack-error', error.facts)
        return refusal(409, 'grant_expired')
      }
      if (error.unsure || error.retryMs || !(error.problems.length || error.code === 'invalid_manifest' || /redirect/.test(error.code))) {
        throw error
      }
      log('slack-error', error.facts)
      return { status: 409, body: { error: 'slack_refused', message: refusedManifest(error, redirectUri) } }
    }
  }

  /** `before`: what is kept again when Slack makes no app. */
  private async make(
    computer: number,
    epoch: number,
    bot: ListedBot,
    by: Pick<PendingApp, 'teamId' | 'userId' | 'redirectUri' | 'displayName'>,
    before: PendingApp | undefined,
    create: () => Promise<unknown>
  ): Promise<Answer> {
    const { log } = this.options
    // Kept before Slack is asked: whatever happens from here on, the owner is told there may be an app already.
    const pending: PendingApp = { ...by, computer, epoch, name: shortName(bot.name, 80), app: null }
    if (!this.keep(computer, epoch, bot.id, pending)) return TOKEN_CHANGED
    this.making.add(bot.id)
    try {
      const made = MadeApp.safeParse(await create())
      if (!made.success) {
        log('slack-app-unusable', { computer, bot: bot.id })
        const message =
          'Slack made the app but gave no app-level token with it. Delete the app at api.slack.com/apps, then try again.'
        return { status: 409, body: { error: 'slack_refused', message } }
      }
      const { app_id: id, app_token: token, credentials } = made.data
      log('slack-app-made', { computer, bot: bot.id, app: id })
      const app = { id, token, clientId: credentials.client_id, clientSecret: credentials.client_secret }
      return this.newLink(bot.id, { ...pending, app }, epoch)
    } catch (error) {
      if (error instanceof SlackError && !error.unsure) {
        if (MADE_IN_PART.has(error.code)) {
          throw new SlackError(error.method, error.code, true)
        }
        this.keep(computer, epoch, bot.id, before)
      }
      throw error
    } finally {
      this.making.delete(bot.id)
    }
  }

  /** The one link that installs the app from now on. */
  private newLink(botId: string, { otherUser: _, ...pending }: PendingApp, epoch: number): Answer {
    const { id: appId, clientId } = pending.app!
    const state = randomBytes(32).toString('base64url')
    const until = this.now() + LINK_MS
    if (!this.keep(pending.computer, epoch, botId, { ...pending, link: { hash: hashOf(state), until } })) return TOKEN_CHANGED
    const link = new URL('https://slack.com/oauth/v2/authorize')
    link.search = new URLSearchParams({
      client_id: clientId,
      scope: this.manifest.scopes.join(','),
      redirect_uri: pending.redirectUri,
      team: pending.teamId,
      state
    }).toString()
    return { status: 200, body: { appId, authorizeUrl: link.href, expiresAt: until } }
  }

  /** Slack sent someone back: `query` is all it says of them. Never throws. */
  async finish(query: string): Promise<Page> {
    const { log } = this.options
    const said = new URLSearchParams(query)
    const state = said.get('state') ?? ''
    try {
      const botId = this.linked(state)?.[0]
      if (botId !== undefined) {
        const done = await this.inTurn(botId, () => this.install(state, said))
        if (done) {
          return done
        }
      }
    } catch (error) {
      // Its message may hold what Slack was sent.
      const { name, code } = error as NodeJS.ErrnoException
      log('error', { name, code })
      return page(500, 'Something went wrong on the connector server. Go back to Orca and connect Slack again.')
    }
    const now = this.now()
    if (now - this.wrong.since > WRONG_MS) {
      this.wrong = { since: now, count: 0 }
    }
    return ++this.wrong.count > MAX_WRONG
      ? page(429, 'Too many tries. Wait a minute.')
      : page(400, 'This link was used already or is too old. Go back to Orca. If the bot is not connected there, connect Slack again.')
  }

  private linked(state: string): [botId: string, pending: PendingApp] | undefined {
    if (!/^[\w-]{43}$/.test(state)) {
      return undefined
    }
    const hash = hashOf(state)
    return Object.entries(this.options.tokenFile.pending()).find(
      ([, pending]) => pending.link?.hash === hash && pending.link.until > this.now() && this.pendingCurrent(pending)
    )
  }

  /** Undefined when the link stopped working while this waited for its turn. */
  private async install(state: string, said: URLSearchParams): Promise<Page | undefined> {
    const { store, tokenFile, log } = this.options
    const [botId, linked] = this.linked(state) ?? []
    if (botId === undefined || !linked?.app || !store.botOf(linked.computer, botId)) {
      return undefined
    }
    const { link: _, ...pending } = linked
    const { app: made, computer, teamId, userId, redirectUri, name } = { ...pending, app: linked.app }
    const epoch = pending.epoch ?? 0
    const failed = (reason: string, why: string): Page => {
      log('slack-install-failed', { bot: botId, reason })
      return page(400, `${why} Go back to Orca and connect Slack again.`)
    }
    const code = said.get('code')
    if (!code || code.length > 1_000) {
      // Nothing was approved, so the link still works.
      const error = said.get('error') ?? ''
      return failed(
        'not_approved',
        error === 'access_denied'
          ? `You did not let ${name} into Slack.`
          : `Slack did not approve ${name}${/^[a-z_]{1,60}$/.test(error) ? ` (${error})` : ''}.`
      )
    }
    // Used up before it is tried, so it can't be tried twice.
    if (!this.keep(computer, epoch, botId, pending)) return undefined
    let tokens: SlackTokens
    let app: Awaited<ReturnType<typeof checkTokens>>['app']
    try {
      const { clientId, clientSecret } = made
      const call = slackApi({ clientId, clientSecret }, { url: this.apiUrl })
      const given = Installed.safeParse(await call('oauth.v2.access', { code, redirect_uri: redirectUri }))
      if (!given.success) {
        return failed('unreadable', 'Slack did not give the permissions this bot needs in one workspace.')
      }
      const { access_token, app_id, team, authed_user } = given.data
      if (app_id !== made.id || team.id !== teamId) {
        return failed('wrong_workspace', 'This was approved for a different workspace from the one chosen in Orca.')
      }
      if (authed_user.id !== userId) {
        this.keep(computer, epoch, botId, { ...pending, otherUser: true })
        return failed('other_user', 'This was approved by a different Slack account from the one whose token was pasted in Orca.')
      }
      tokens = { bot: access_token, app: made.token }
      const checked = await checkTokens(tokens, userId, this.apiUrl)
      app = checked.app
      this.names.set(`${teamId}:${userId}`, { names: namesOf(checked.profile), at: this.now() })
    } catch (error) {
      if (error instanceof SlackError) {
        log('slack-error', { bot: botId, ...error.facts })
        return failed(
          error.code,
          /redirect/.test(error.code)
            ? `Slack did not accept the return address ${redirectUri}. ${USE_HTTPS}`
            : `Slack did not finish it (${error.code}).`
        )
      }
      return error instanceof Refused
        ? failed('refused', `Slack let the bot in, but it can't work yet: ${error.message}.`)
        : failed('no_connection', 'Slack let the bot in, but its connection for messages did not open.')
    }
    // As in Orca Cloud: wherever the bot was invited, for its owner and the people Orca lists.
    const theirs = store.tx(() => {
      // Asked again: since the app was made, someone else may have become the owner of this bot or computer.
      const may = store.tokenEpoch(computer) === epoch && store.mayConnect(botId, teamId, userId)
      if (may) {
        this.slack.install(computer, botId, userId, { ...app, onlyOwner: false, channels: [] })
      }
      return may
    })
    if (!theirs) {
      return failed('not_owner', `${name} or its computer belongs to another Slack account. Ask whoever runs the connector server to allow yours.`)
    }
    // The install was authorized when it committed. Keep the token file's existing crash recovery.
    try {
      store.tx(() => tokenFile.set(botId, tokens))
    } catch (error) {
      this.slack.removeApp(botId, true)
      throw error
    }
    this.options.startBot(botId, tokens)
    // Described before the others: the sooner after it was made, the less anyone has changed there.
    this.lists.set(computer, (this.lists.get(computer) ?? []).toSorted((a, b) => +(b.id === botId) - +(a.id === botId)))
    this.connected(computer, botId)
    log('connected', { computer, bot: botId, app: app.appId, team: teamId })
    return page(200, `${name} is connected to Slack. You can close this page and go back to Orca.`)
  }

  private async remove(computer: number, epoch: number, botId: string, team: string | null): Promise<Answer> {
    const { store, tokenFile, log } = this.options
    if (store.tokenEpoch(computer) !== epoch) return TOKEN_CHANGED
    const bot = store.botOf(computer, botId)
    const teamId = bot?.slack?.teamId ?? tokenFile.pending()[botId]?.teamId ?? TEST_TEAM_ID
    if (bot && (!team || team === teamId)) {
      this.slack.removeApp(botId, true)
      try {
        this.keep(computer, epoch, botId, undefined)
      } finally {
        await this.options.stopBot(botId)
      }
      log('disconnected', { computer, bot: botId })
    }
    return NO_CONTENT
  }

  private keep(computer: number, epoch: number, botId: string, pending: PendingApp | undefined): boolean {
    const { store, tokenFile } = this.options
    return store.tx(() => {
      if (store.tokenEpoch(computer) !== epoch) return false
      tokenFile.set(botId, pending && { pending })
      return true
    })
  }

  /** Slack takes plain HTTP only on the computer the browser runs on. */
  private redirectUri(): string {
    const url = this.options.publicUrl()
    if (url.startsWith('https://')) {
      return url + CALLBACK_PATH
    }
    const { port } = new URL(url)
    return `http://localhost${port ? `:${port}` : ''}${CALLBACK_PATH}`
  }

  private async inTurn<T>(botId: string, run: () => Promise<T>): Promise<T> {
    const before = this.turns.get(botId)
    const mine = (before ?? Promise.resolve()).then(run)
    const over = mine.then(() => {}, () => {})
    this.turns.set(botId, over)
    try {
      return await mine
    } finally {
      if (this.turns.get(botId) === over) {
        this.turns.delete(botId)
      }
    }
  }
}

/** Whether a bot without a Slack app is in the test workspace, or waits to be. */
const inTest = ({ noTest, connected }: Bot): boolean => connected || !noTest

const hashOf = (state: string): string => createHash('sha256').update(state).digest('hex')

const USE_HTTPS =
  'Give the connector server an HTTPS address (--public-url, or ORCA_CONNECTOR_PUBLIC_URL with Docker) and restart it.'

/** Orca shows it after "Slack refused to set up the app:". */
const notTheirs = (botId: string, userId: string): string =>
  'nothing was made there, because this bot or the other bots of this computer belong to another Slack account or ' +
  'workspace. Whoever runs the connector server can allow yours: orca-connector bot add ' +
  // To be pasted in a shell, and the computer chose it.
  `${/^\w[\w-]*$/.test(botId) ? botId : '<bot id>'} --computer <computer> --owner ${userId}`

/** Orca drops words that are too long, so what Slack says is cut before what to do about it. */
function refusedManifest({ code, problems }: SlackError, redirectUri: string): string {
  if (code === 'invalid_manifest' && !problems.length) {
    return 'Slack gave no details about the invalid manifest. Check it using From a manifest at api.slack.com/apps.'
  }
  const said = problems.join('; ') || code
  return /redirect/.test(said + code)
    ? `it does not accept the return address ${redirectUri.slice(0, 120)} (${said.slice(0, 150)}). ${USE_HTTPS} Then connect Slack again.`
    : said.slice(0, MAX_REFUSAL)
}

const page = (status: number, words: string): Page => ({
  status,
  html: `<!doctype html><meta charset="utf-8"><title>Connect Slack</title>\n<p>${escaped(words)}</p>\n`
})

const escaped = (text: string): string => text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`)
