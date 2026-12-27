import assert from 'node:assert/strict'
import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { BOT, CHANNEL, FakeSlack } from './fake-slack.js'
import { FakeOrca } from './fake-orca.js'
import { TOKENS, until } from './slack-harness.js'

const MAIN = fileURLToPath(new URL('../src/cli/main.js', import.meta.url))

async function setUp(t: TestContext) {
  const slack = await new FakeSlack().start()
  const dir = mkdtempSync(join(tmpdir(), 'orca-connector-slack-'))
  const db = join(dir, 'connector.db')
  let server: ChildProcess | undefined
  t.after(() => {
    server?.kill('SIGKILL')
    slack.stop()
    rmSync(dir, { recursive: true })
  })
  let complaint = ''
  const env = { ...process.env, ORCA_CONNECTOR_SLACK_API: slack.url, NODE_NO_WARNINGS: '1' }
  /** Runs a command; `input` is what it reads. Gives what it printed, or throws what it complained of. */
  const cli = async (args: string[], input = ''): Promise<string> => {
    const child = spawn(process.execPath, [MAIN, ...args, '--db', db], { env })
    let out = ''
    let err = ''
    child.stdout.on('data', (data) => (out += data))
    child.stderr.on('data', (data) => (err += data))
    child.stdin.end(input)
    const [code] = await once(child, 'close')
    complaint = err
    if (code) {
      throw new Error(err)
    }
    return out.trim()
  }
  const token = await cli(['token', 'issue', 'desk'])
  await cli(['bot', 'add', 'bot-1', '--computer', 'desk', '--owner', 'U0OWNER'])
  return {
    slack,
    dir,
    db,
    cli,
    /** What the last command said beside its result. */
    complaint: () => complaint,
    token,
    kill: async () => {
      server!.kill('SIGKILL')
      await once(server!, 'exit')
    },
    serve: async (): Promise<string> => {
      server = spawn(process.execPath, [MAIN, 'serve', '--port', '0', '--db', db], {
        env,
        stdio: ['ignore', 'pipe', 'inherit']
      })
      for await (const line of createInterface({ input: server.stdout! })) {
        const { event, port } = JSON.parse(line) as { event: string; port: number }
        if (event === 'listening') {
          server.stdout!.resume()
          return `http://127.0.0.1:${port}`
        }
      }
      throw new Error('the server never listened')
    }
  }
}

const both = `${TOKENS.app}\n${TOKENS.bot}\n`

test('tokens are read from standard input or a file, checked with Slack, and kept private', async (t) => {
  const { slack, dir, db, cli } = await setUp(t)
  const add = ['slack', 'add', 'bot-1', '--only-owner', '--channel', CHANNEL]
  const added = JSON.parse(await cli(add, both))
  assert.deepEqual(
    [added.teamId, added.appId, added.botUserId, added.onlyOwner, added.channels],
    ['T0HOME', 'A0BOT', BOT, true, [CHANNEL]]
  )
  assert.deepEqual(added.notPermitted, ['public channels: channels:history, channels:read'])
  const kept = `${db}.slack.json`
  assert.equal(statSync(kept).mode & 0o777, 0o600)
  assert.deepEqual(JSON.parse(readFileSync(kept, 'utf8')), { 'bot-1': TOKENS })

  await cli(['slack', 'remove', 'bot-1'])
  assert.deepEqual(JSON.parse(readFileSync(kept, 'utf8')), {})
  const file = join(dir, 'tokens')
  writeFileSync(file, `BOT=${TOKENS.bot}\nAPP="${TOKENS.app}"\n`)
  await cli([...add, '--tokens', file])
  assert.deepEqual(JSON.parse(readFileSync(kept, 'utf8')), { 'bot-1': TOKENS })

  const refused = async (why: RegExp, input = both, args = add) => {
    await assert.rejects(cli(args, input), (error: Error) => {
      assert.match(error.message, why)
      assert.doesNotMatch(error.message, /secret/)
      return true
    })
  }
  await refused(/two tokens/, TOKENS.bot)
  await refused(/no bot bot-2/, both, ['slack', 'add', 'bot-2'])
  await refused(/--channel is/, both, ['slack', 'add', 'bot-1', '--channel', 'general'])
  slack.socketApp = 'A0OTHER'
  await refused(/different Slack apps/)
  slack.socketApp = 'A0BOT'
  slack.failNext('auth.test', { error: 'invalid_auth' })
  await refused(/invalid_auth/)
  slack.users.get('U0OWNER')!.is_restricted = true
  await refused(/not a full member/)
  slack.scopes = 'chat:write,users:read'
  await refused(/lacks permissions: app_mentions:read, reactions:write/)
})

test('a bot is opened to others or to every channel only by saying so', async (t) => {
  const { cli } = await setUp(t)
  const limits = (out: string): unknown[] => {
    const { onlyOwner, channels } = JSON.parse(out)
    return [onlyOwner, channels]
  }
  const add = (...flags: string[]) => cli(['slack', 'add', 'bot-1', ...flags], both)
  const limit = (...flags: string[]) => cli(['slack', 'limit', 'bot-1', ...flags])
  await assert.rejects(add(), /--channel .* or --all-channels/)
  // Only its owner, unless told otherwise.
  assert.deepEqual(limits(await add('--channel', CHANNEL)), [true, [CHANNEL]])
  assert.deepEqual(limits(await add()), [true, [CHANNEL]], 'new tokens, same limits')
  assert.deepEqual(limits(await limit('--channel', 'C0OTHER')), [true, ['C0OTHER']])
  assert.deepEqual(limits(await limit('--allow-listed')), [false, ['C0OTHER']])
  assert.deepEqual(limits(await limit('--only-owner')), [true, ['C0OTHER']])
  assert.deepEqual(limits(await limit('--all-channels')), [true, []])
  assert.deepEqual(limits(await limit()), [true, []])
  await assert.rejects(limit('--all-channels', '--channel', CHANNEL), /not both/)
  await assert.rejects(limit('--only-owner', '--allow-listed'), /not both/)
})

test('a channel the bot could only be silent in is refused, with what to do about it', async (t) => {
  const { slack, cli, complaint } = await setUp(t)
  slack.channels.set('C0PUBLIC', { is_private: false })
  slack.channels.set('C0SHARED', { is_ext_shared: true })
  slack.channels.set('C0OLD', { is_archived: true })
  slack.channels.set('C0AWAY', { is_member: false })
  const add = (channel: string) => cli(['slack', 'add', 'bot-1', '--channel', channel], both)
  const limit = (...flags: string[]) => cli(['slack', 'limit', 'bot-1', ...flags])
  const channels = async () => JSON.parse(await limit()).channels

  await assert.rejects(add('C0PUBLIC'), /C0PUBLIC.*channels:history, channels:read.*message\.channels/)
  await assert.rejects(add('C0SHARED'), /shared with another company/)
  await assert.rejects(limit(), /say where/, 'nothing was saved')

  await add(CHANNEL)
  assert.doesNotMatch(complaint(), /Warning/)
  await assert.rejects(limit('--channel', CHANNEL, '--channel', 'C0PUBLIC'), /channels:read/)
  await assert.rejects(limit('--channel', 'C0SHARED'), /shared with another company/)
  await assert.rejects(limit('--channel', 'C0OLD'), /archived/)
  slack.failNext('conversations.info', { status: 500, error: 'internal_error' })
  await assert.rejects(limit('--channel', 'C0NEW'), /conversations\.info: internal_error/)
  assert.deepEqual(await channels(), [CHANNEL], 'a refusal changes nothing')

  // Read, but not heard: threads would go unanswered.
  slack.scopes += ',channels:read'
  await assert.rejects(limit('--channel', 'C0PUBLIC'), /needs channels:history and/)
  slack.scopes += ',channels:history'
  await limit('--channel', 'C0PUBLIC')
  assert.deepEqual(await channels(), ['C0PUBLIC'])
  slack.scopes = slack.scopes.replace('im:history,', '')
  await assert.rejects(limit('--channel', 'dm'), /im:history.*message\.im/)

  // Before the bot is invited, Slack hides a private channel from it.
  slack.failNext('conversations.info', { error: 'channel_not_found' })
  await limit('--channel', 'C0HIDDEN')
  assert.match(complaint(), /Warning: .*C0HIDDEN.*invite/)
  await limit('--channel', 'C0AWAY')
  assert.match(complaint(), /Warning: .*not in C0AWAY/)
  slack.failNext('conversations.info', { error: 'channel_not_found' })
  await add(CHANNEL)
  assert.match(complaint(), /Warning: .*invite/)
  assert.deepEqual(await channels(), [CHANNEL])
})

test('taking access away does not wait for Slack', async (t) => {
  const { slack, cli } = await setUp(t)
  await cli(['slack', 'add', 'bot-1', '--allow-listed', '--channel', CHANNEL, '--channel', 'C0OTHER'], both)
  const calls = slack.calls.length
  await cli(['slack', 'limit', 'bot-1', '--only-owner', '--channel', CHANNEL])
  assert.equal(slack.calls.length, calls)
})

test('a damaged token file is refused without quoting it', async (t) => {
  const { db, cli } = await setUp(t)
  writeFileSync(`${db}.slack.json`, `{"bot-1":{"bot":${TOKENS.bot}}}`)
  await assert.rejects(cli(['serve', '--port', '0']), (error: Error) => {
    assert.match(error.message, /slack\.json/)
    assert.doesNotMatch(error.message, /xoxb|secret/)
    return true
  })
})

test('from Slack to Orca and back, with the server killed on the way', { timeout: 30_000 }, async (t) => {
  const { slack, cli, token, serve, kill } = await setUp(t)
  await cli(['slack', 'add', 'bot-1', '--only-owner', '--channel', CHANNEL], both)
  const orca = new FakeOrca(await serve(), token)
  await orca.hello()
  const answer = { safeParse: () => ({ success: true, data: null }) }
  const app = { v: 1, teamId: 'T0HOME' }
  assert.ok((await orca.call('POST', '/v1/connector/bots/bot-1/slack/apps', app, answer)).ok)
  await until('connected', () => slack.sockets.size === 1)
  const asked = await slack.say('U0OWNER', `<@${BOT}> go`)
  await kill()
  await until('disconnected', () => slack.sockets.size === 0)

  orca.origin = await serve()
  await orca.hello()
  // Kept before Slack was told it arrived, so the next process has it.
  const [start] = await orca.deliveries()
  assert.equal(start?.prompt, 'go')
  await orca.accept(start)
  await orca.answer(start, 'the answer')
  await kill()
  await serve()
  await until('answered', () => slack.reactionsOn(asked).includes('white_check_mark'))
  await sleep(1_500)
  // A kill while Slack was taking the status leaves it up until the server has looked for it, 5 seconds on.
  await until('the status is gone', () => slack.posts(asked.ts).length === 1)
  assert.deepEqual(slack.posts(asked.ts), ['the answer'])
})
