#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { chmodSync, existsSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { parseArgs } from 'node:util'
import { createConnectorServer, type Log } from '../host/server.js'
import { Refused, Store } from '../store/store.js'

const USAGE = `orca-connector: an unofficial connector server for Orca

  token issue <computer>                 make a computer's token; it is shown once
  token revoke <computer>
  bot add <bot id> --computer <computer> --owner <user id>
  serve [--host 127.0.0.1] [--port 8787] [--public-url <url>]

Until Slack works, these stand in for it:
  send <bot id> --as <user id> [--conversation <id>] <text>
  answer <conversation> --as <user id> --option <id> [--prompt <id>]
  stop <conversation> --as <user id>
  show <bot id> [--conversation <id>]    deliveries, open prompts and replies

Every command takes --db <file> (default orca-connector.db, or $ORCA_CONNECTOR_DB).`

const log: Log = (event, facts) =>
  console.log(JSON.stringify({ at: new Date().toISOString(), event, ...facts }))

function run(): void {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      db: { type: 'string', default: process.env.ORCA_CONNECTOR_DB ?? 'orca-connector.db' },
      host: { type: 'string', default: '127.0.0.1' },
      port: { type: 'string', default: '8787' },
      'public-url': { type: 'string' },
      computer: { type: 'string' },
      owner: { type: 'string' },
      as: { type: 'string' },
      conversation: { type: 'string' },
      option: { type: 'string' },
      prompt: { type: 'string' },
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

  // The file holds people's messages: only its owner may read it.
  process.umask(0o077)
  for (const file of [values.db, `${values.db}-wal`, `${values.db}-shm`]) {
    if (existsSync(file)) {
      chmodSync(file, 0o600)
    }
  }
  const store = new Store(values.db)
  if (command === 'serve') {
    serve(store, values.host, Number(values.port), values['public-url'])
    return
  }
  try {
    switch (command === 'token' || command === 'bot' ? `${command} ${args.shift()}` : command) {
      case 'token issue':
        console.log(store.issueToken(need(args[0], 'a computer name')))
        break
      case 'token revoke':
        store.revokeToken(need(args[0], 'a computer name'))
        break
      case 'bot add':
        store.addBot(
          need(args[0], 'a bot id'),
          need(values.computer, '--computer'),
          user(values.owner, '--owner')
        )
        break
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

const print = (value: unknown): void => console.log(JSON.stringify(value, null, 2))

function serve(store: Store, host: string, port: number, publicUrl: string | undefined): void {
  const url = publicUrl?.replace(/\/+$/, '') ?? `http://${host}:${port}`
  const { server, stop } = createConnectorServer({ store, log, publicUrl: () => url })
  server.on('error', (error: NodeJS.ErrnoException) => {
    console.error(`cannot listen on ${host}:${port}: ${error.code}`)
    process.exitCode = 1
    store.close()
  })
  server.listen(port, host, () => {
    log('listening', { host, port: (server.address() as AddressInfo).port })
  })
  const end = (): void => {
    void stop().then(() => store.close())
  }
  process.once('SIGTERM', end)
  process.once('SIGINT', end)
}

try {
  run()
} catch (error) {
  const known = error instanceof Refused || (error as NodeJS.ErrnoException).code?.startsWith('ERR_PARSE_ARGS')
  console.error(known ? (error as Error).message : error)
  process.exitCode = 1
}
