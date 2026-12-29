#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { chmodSync, existsSync, readFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { parseArgs } from 'node:util'
import { githubSettings, GitHubRefusal, lookupGitHubOrg, lookupGitHubUser, type GitHubSettings } from '../github/client.js'
import { ComputersPage } from '../github/page.js'
import { GitHubStore, GitHubTokens } from '../github/store.js'
import { createMetricsServer } from '../host/metrics.js'
import { createConnectorServer, type Log } from '../host/server.js'
import { SlackBot, type SlackTokens } from '../slack/bot.js'
import { SlackConnect } from '../slack/connect.js'
import { validSlackBotName } from '../slack/manifest.js'
import { checkChannels, checkTokens, readTokenText, TokenFile } from '../slack/setup.js'
import { SlackStore } from '../store/slack-store.js'
import { NewerDatabase } from '../store/database.js'
import { encryptionKeys } from '../store/secret-file.js'
import { Refused, Store, type SlackApp } from '../store/store.js'

const USAGE = `orca-connector: an unofficial connector server for Orca

  serve [--host 127.0.0.1] [--port 8787] [--public-url <url>] [--keep-days 7] [--max-db-mb 500]
    [--github-client-id <id>] [--github-org <organization> ...]
  token issue <computer>                 make a computer's token; it is shown once, and is for one computer only
  token revoke <computer>                its bots stay on record; issue again to put another computer in its place
  token assign <computer> <GitHub login>  give a CLI computer to a GitHub account
  token unassign <computer>              take back an assigned CLI computer and restore any suspended token
  org accept <organization>             let in the GitHub organization that has this name now
  slack name <bot id> <name>            set the bot user's name for the next Slack app Orca makes
  slack limit <bot id> [limits]          change who may ask and where, at once; prints the result
    --only-owner                         only the bot's owner may ask
    --allow-listed                       the people Orca lists for the bot may ask too
    --channel <channel id>|dm            only here, instead of where it was before; repeat for more
    --all-channels                       everywhere the bot is a member, and in direct messages

Connect Slack in Orca does the rest: the owner and the people Orca lists may ask everywhere the bot is.
Only its owner can connect a bot there again, and only the owners of a computer's bots can connect new ones.
To let someone else do it:
  bot add <bot id> --computer <computer> --owner <user id>

To connect a bot by hand:
  bot add                                as above
  slack add <bot id> [--tokens <file>] [limits]
                                         give a bot its Slack app, or new tokens; reads the xoxb- and
                                         xapp- tokens from the file, or from standard input
                                         only the owner may ask, unless the limits say otherwise
  slack remove <bot id>

To try a bot without Slack:
  bot add <bot id> --computer <computer> --owner <user id> --test
  send <bot id> --as <user id> [--conversation <id>] <text>
  answer <conversation> --as <owner's id> --option=<id> [--prompt <id>]
  stop <conversation> --as <owner's id>
  show <bot id> [--conversation <id>]    deliveries, open prompts and replies

To keep the Slack and GitHub tokens encrypted, set $ORCA_CONNECTOR_ENCRYPTION_KEY, or
$ORCA_CONNECTOR_ENCRYPTION_KEY_FILE, for every command, and restart the server. The README says how to change the key.
  decrypt                                write them in the open again, to go on without the key

For "serve", --metrics-port <port> (or $ORCA_CONNECTOR_METRICS_PORT) enables /metrics on a separate port.
Every command takes --db <file> (default orca-connector.db, or $ORCA_CONNECTOR_DB). Slack tokens are kept
beside it, in <file>.slack.json. Restart the server after "slack add" or "slack remove".`

const logLine = (event: string, facts: Parameters<Log>[1]) =>
  JSON.stringify({ at: new Date().toISOString(), event, ...facts })
const log: Log = (event, facts) => console.log(logLine(event, facts))

// For tests, which answer in Slack's place.
const SLACK_API = process.env.ORCA_CONNECTOR_SLACK_API

async function run(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      db: { type: 'string', default: process.env.ORCA_CONNECTOR_DB ?? 'orca-connector.db' },
      host: { type: 'string', default: '127.0.0.1' },
      port: { type: 'string', default: '8787' },
      'metrics-port': { type: 'string', default: process.env.ORCA_CONNECTOR_METRICS_PORT || undefined },
      'public-url': { type: 'string' },
      'github-client-id': { type: 'string', default: process.env.ORCA_CONNECTOR_GITHUB_CLIENT_ID },
      'github-org': { type: 'string', multiple: true },
      computer: { type: 'string' },
      owner: { type: 'string' },
      test: { type: 'boolean' },
      as: { type: 'string' },
      conversation: { type: 'string' },
      option: { type: 'string' },
      prompt: { type: 'string' },
      tokens: { type: 'string' },
      'only-owner': { type: 'boolean' },
      'allow-listed': { type: 'boolean' },
      channel: { type: 'string', multiple: true },
      'all-channels': { type: 'boolean' },
      'keep-days': { type: 'string', default: '7' },
      'max-db-mb': { type: 'string', default: '500' },
      help: { type: 'boolean', short: 'h' }
    }
  })
  const [command, ...args] = positionals
  if (values.help || !command) {
    console.log(USAGE)
    return
  }
  const need = (value: string | undefined, what: string): string => {
    if (!value) {
      throw new Refused(`missing ${what}\n\n${USAGE}`)
    }
    return value
  }
  // As Slack writes a person's id; Orca drops any other from "Who can ask".
  const user = (value: string | undefined, what: string): string => {
    if (!/^[UW][A-Z0-9]{1,31}$/.test(need(value, what))) {
      throw new Refused(`${what} is a Slack user id, such as U0OWNER`)
    }
    return value!
  }

  const number = (value: string, what: string): number => {
    if (!(Number(value) > 0)) {
      throw new Refused(`${what} is a number above 0`)
    }
    return Number(value)
  }
  if (values['only-owner'] && values['allow-listed']) {
    throw new Refused('--only-owner or --allow-listed, not both')
  }
  if (values.channel && values['all-channels']) {
    throw new Refused('--channel or --all-channels, not both')
  }
  /** What the flags say, over what holds now: leaving one out never opens a bot to more. */
  const limitsOver = (now: SlackApp | null): Pick<SlackApp, 'onlyOwner' | 'channels'> => {
    const channels = values['all-channels'] ? [] : (values.channel ?? now?.channels)
    if (!channels) {
      throw new Refused('say where the bot may work: --channel <channel id>, or --all-channels')
    }
    return {
      onlyOwner: values['only-owner'] || (!values['allow-listed'] && (now?.onlyOwner ?? true)),
      channels
    }
  }
  const wrong = values.channel?.find((channel) => channel !== 'dm' && !/^[CG][A-Z0-9]{2,31}$/.test(channel))
  if (wrong) {
    throw new Refused(`--channel is a channel id, such as C0123ABCD, or dm; not ${wrong}`)
  }
  const github = command === 'serve'
    ? githubSettings(
        values['github-client-id'],
        values['github-org'] ?? process.env.ORCA_CONNECTOR_GITHUB_ORGS?.split(','),
        values['public-url']
      )
    : undefined
  const keys = encryptionKeys()

  // The file holds people's messages: only its owner may read it.
  process.umask(0o077)
  for (const file of [values.db, `${values.db}-wal`, `${values.db}-shm`]) {
    if (existsSync(file)) {
      chmodSync(file, 0o600)
    }
  }
  const store = new Store(values.db)
  const slack = new SlackStore(store)
  const tokenFile = new TokenFile(`${values.db}.slack.json`, keys)
  const githubTokens = new GitHubTokens(`${values.db}.github.json`, keys)
  if (command === 'serve') {
    const metrics = values['metrics-port']
    if (metrics !== undefined && (!/^\d+$/.test(metrics) || Number(metrics) > 65535)) {
      throw new Refused('--metrics-port is an integer from 0 to 65535')
    }
    serve(store, tokenFile, {
      host: values.host,
      port: Number(values.port),
      metricsPort: metrics === undefined ? undefined : Number(metrics),
      publicUrl: values['public-url'],
      github,
      githubTokens,
      encryption: keys.length > 0,
      keepMs: number(values['keep-days'], '--keep-days') * 24 * 60 * 60_000,
      maxBytes: number(values['max-db-mb'], '--max-db-mb') * 1024 * 1024
    })
    return
  }
  const files = [tokenFile, githubTokens]
  // With no key, or the wrong one, for either file nothing may be written.
  const checkFiles = (): void => files.forEach((file) => file.check())
  const accounts = new GitHubStore(store)
  const auditToken = (event: string, computer: string): void => {
    const owner = accounts.ownerOf(computer)
    if (owner) console.error(logLine(event, owner))
  }
  const unresolved = (error: unknown): never => {
    if (error instanceof GitHubRefusal) throw new Refused('GitHub could not resolve that exact name. Check it and try again.')
    throw error
  }
  try {
    switch (['token', 'org', 'bot', 'slack'].includes(command) ? `${command} ${args.shift()}` : command) {
      case 'token issue': {
        const computer = need(args[0], 'a computer name')
        console.log(store.issueToken(computer))
        auditToken('github-token-issued', computer)
        break
      }
      case 'token revoke': {
        const computer = need(args[0], 'a computer name')
        store.revokeToken(computer)
        auditToken('github-token-revoked', computer)
        break
      }
      case 'token assign': {
        if (args.length !== 2) throw new Refused('Use token assign <computer> <GitHub login>.')
        const [name, login] = args as [string, string]
        const user = await lookupGitHubUser(login).catch(unresolved)
        const computer = accounts.assign(name, user)
        log('github-computer-assigned', { computer, githubId: user.id, login: user.login })
        break
      }
      case 'token unassign': {
        if (args.length !== 1) throw new Refused('Use token unassign <computer>.')
        const { tokenRestored, ...owner } = accounts.unassign(args[0]!)
        log('github-computer-unassigned', owner)
        if (tokenRestored) console.error('The suspended token is active again.')
        break
      }
      case 'org accept': {
        const org = await lookupGitHubOrg(need(args[0], 'an organization')).catch(unresolved)
        accounts.acceptOrg(org)
        log('github-organization-accepted', { organization: org.login, id: org.id })
        break
      }
      case 'bot add':
        store.addBot(
          need(args[0], 'a bot id'),
          need(values.computer, '--computer'),
          user(values.owner, '--owner'),
          values.test
        )
        break
      case 'slack add': {
        const botId = need(args[0], 'a bot id')
        const bot = store.bot(botId)
        if (!bot) {
          throw new Refused(`no bot ${botId}; add it with: bot add`)
        }
        limitsOver(bot.slack)
        checkFiles()
        const tokens = readTokenText(readFileSync(values.tokens ?? 0, 'utf8'))
        const { app, missing } = await checkTokens(tokens, bot.owner, SLACK_API)
        // Channels of another workspace say nothing about this one's.
        const limits = limitsOver(bot.slack?.teamId === app.teamId ? bot.slack : null)
        warn(await checkChannels(tokens.bot, limits.channels, SLACK_API))
        store.tx(() => {
          // Again: the server may have started with a key since.
          checkFiles()
          slack.setApp(botId, { ...app, ...limits })
          tokenFile.set(botId, tokens)
        })
        print({ ...app, ...limits, notPermitted: missing })
        console.error('Restart the server, then finish Connect Slack for the bot in Orca.')
        break
      }
      case 'slack name': {
        const botId = need(args[0], 'a bot id')
        const name = args[1] ?? ''
        if (args.length > 2 || !validSlackBotName(name)) {
          throw new Refused(
            'Give one Slack name of up to 80 characters using Latin letters, digits, spaces, hyphens, underscores or periods. ' +
            'Put a letter or digit within the first 21 characters and quote names with spaces.'
          )
        }
        slack.setBotName(botId, name)
        break
      }
      case 'slack limit': {
        const botId = need(args[0], 'a bot id')
        const now = store.bot(botId)?.slack ?? null
        const limits = limitsOver(now)
        // Only what is new is checked: taking access away must work at once, whether Slack answers or not.
        const added = limits.channels.filter((channel) => !now?.channels.includes(channel))
        if (now && added.length) {
          const tokens = tokenFile.read()[botId]
          if (!tokens) {
            throw new Refused(`no Slack tokens are kept for ${botId}; give them with: slack add`)
          }
          warn(await checkChannels(tokens.bot, added, SLACK_API))
        }
        slack.setLimits(botId, limits)
        print(limits)
        break
      }
      case 'slack remove': {
        const botId = need(args[0], 'a bot id')
        // All or nothing. If this dies right after the file is written, the same command again finishes it.
        store.tx(() => {
          checkFiles()
          slack.removeApp(botId)
          tokenFile.set(botId, undefined)
        })
        break
      }
      case 'decrypt': {
        const decrypted = store.tx(() => {
          checkFiles()
          return files.filter((file) => file.decrypt()).map((file) => file.path)
        })
        print({ decrypted })
        console.error('Take the encryption key out of the settings before the server starts: with it, it encrypts them again.')
        break
      }
      case 'send': {
        const botId = need(args.shift(), 'a bot id')
        const { conversation } = values
        const message = { botId, userId: user(values.as, '--as'), text: args.join(' '), conversation }
        print(store.ask(message, Date.now()))
        break
      }
      case 'answer': {
        const conversation = need(args[0], 'a conversation')
        const optionId = need(values.option, '--option')
        const press = { conversation, userId: user(values.as, '--as'), optionId, promptId: values.prompt }
        print({ deliveryId: store.answer(press, Date.now()) })
        break
      }
      case 'stop': {
        const conversation = need(args[0], 'a conversation')
        print({ deliveryId: store.cancel(conversation, user(values.as, '--as'), Date.now()) })
        break
      }
      case 'show':
        print(store.show(need(args[0], 'a bot id'), values.conversation))
        break
      default:
        throw new Refused(`unknown command\n\n${USAGE}`)
    }
  } finally {
    store.close()
  }
}

const warn = (warnings: string[]): void => warnings.forEach((each) => console.error(`Warning: ${each}`))

const print = (value: unknown): void => console.log(JSON.stringify(value, null, 2))

type ServeOptions = {
  host: string
  port: number
  metricsPort: number | undefined
  publicUrl: string | undefined
  github: GitHubSettings | undefined
  githubTokens: GitHubTokens
  encryption: boolean
  keepMs: number
  maxBytes: number
}

function serve(store: Store, tokenFile: TokenFile, options: ServeOptions): void {
  const { host, port, metricsPort, publicUrl, keepMs, maxBytes } = options
  if (publicUrl !== undefined && !/^https?:\/\/[^/]/.test(URL.parse(publicUrl)?.href ?? '')) {
    throw new Refused('--public-url is an address such as https://connector.example.net')
  }
  const given = publicUrl && URL.parse(publicUrl)!.href.replace(/\/+$/, '')
  const url = (): string =>
    given || `http://${host.includes(':') ? `[${host}]` : host}:${(server.address() as AddressInfo).port}`
  const computersPage = options.github && new ComputersPage(store, options.githubTokens, options.github, log)
  const bots = new Map<string, SlackBot>()
  let ending = false
  const startBot = (botId: string, tokens: SlackTokens): void => {
    void bots.get(botId)?.stop()
    const bot = new SlackBot({ store, botId, tokens, log, ...(SLACK_API ? { apiUrl: SLACK_API } : {}) })
    bots.set(botId, bot)
    // One connected while the server stops waits for its next start.
    if (!ending) {
      bot.start()
    }
  }
  const connect = new SlackConnect({
    store,
    tokenFile,
    log,
    publicUrl: url,
    startBot,
    stopBot: async (botId) => {
      const bot = bots.get(botId)
      bots.delete(botId)
      await bot?.stop()
    },
    ...(SLACK_API ? { apiUrl: SLACK_API } : {})
  })
  const { server, stop } = createConnectorServer({
    store,
    log,
    publicUrl: url,
    slackBot: (botId) => bots.get(botId),
    connect,
    computersPage
  })
  const slack = new SlackStore(store)
  // Cleaning keeps to the limit; past this, writes fail, and Slack and Orca send again what wasn't kept.
  store.setHardLimit(maxBytes * 1.25)
  const upkeep = (): void => {
    try {
      const now = Date.now()
      void computersPage?.upkeep().catch(() => log('github-membership-check-failed', { reason: 'internal_error' }))
      store.expire(now)
      slack.endLost(now)
      const deleted = slack.clean(now, keepMs, maxBytes)
      if (deleted) {
        log('cleaned', { deleted, bytes: store.size() })
      }
      // Last: a token file that can't be read must not hold up the rest.
      connect.forgetOldCredentials()
    } catch (error) {
      const { name, code } = error as NodeJS.ErrnoException
      log('error', { name, code })
    }
  }
  // A damaged file stops the server here, and so does one that needs another key.
  tokenFile.read()
  options.githubTokens.check()
  const metrics = metricsPort === undefined ? undefined : createMetricsServer(store, bots, !!computersPage)
  let timer: NodeJS.Timeout | undefined
  const start = (): void => {
    if (ending) {
      return
    }
    if (metrics) {
      log('metrics-listening', { host, port: (metrics.address() as AddressInfo).port })
    }
    log('listening', { host, port: (server.address() as AddressInfo).port })
    // Only now: a second server on this port must not take the bots' messages.
    store.askHellos()
    try {
      store.tx(() => {
        for (const file of [tokenFile, options.githubTokens]) {
          if (file.encrypt()) {
            log('token-file-encrypted', { file: file.path })
          }
        }
      })
    } catch (error) {
      // The files are as they were, or done: the next start goes on from there.
      fail(error instanceof Refused ? error.message : `cannot encrypt the token files: ${(error as NodeJS.ErrnoException).code}`)
      return
    }
    if (options.encryption) {
      log('token-encryption-on', {})
    }
    connect.settle()
    upkeep()
    timer = setInterval(upkeep, 60_000)
    Object.entries(tokenFile.read()).forEach(([botId, tokens]) => startBot(botId, tokens))
  }
  const end = (): void => {
    if (ending) {
      return
    }
    ending = true
    clearInterval(timer)
    metrics?.close()
    metrics?.closeAllConnections()
    void Promise.all([stop(), computersPage?.stop(), ...[...bots.values()].map((bot) => bot.stop())]).then(() => store.close())
  }
  const fail = (why: string): void => {
    console.error(why)
    process.exitCode = 1
    end()
  }
  const listenFailed = (failedPort: number, error: NodeJS.ErrnoException): void =>
    fail(`cannot listen on ${host}:${failedPort}: ${error.code}`)
  metrics?.on('error', (error: NodeJS.ErrnoException) => listenFailed(metricsPort!, error))
  server.on('error', (error: NodeJS.ErrnoException) => listenFailed(port, error))
  process.once('SIGTERM', end)
  process.once('SIGINT', end)
  server.listen(port, host, () => {
    if (metrics && !ending) {
      metrics.listen(metricsPort!, host, start)
    } else {
      start()
    }
  })
}

try {
  await run()
} catch (error) {
  const known =
    error instanceof Refused || error instanceof NewerDatabase || (error as NodeJS.ErrnoException).code?.startsWith('ERR_PARSE_ARGS')
  console.error(known ? (error as Error).message : error)
  process.exitCode = 1
}
