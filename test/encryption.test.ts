// The token files under a key: what is on the volume, and what happens when a step or a key goes wrong.
import assert from 'node:assert/strict'
import { type ChildProcess, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { GitHubStore, GitHubTokens } from '../src/github/store.js'
import { TokenFile } from '../src/slack/setup.js'
import { encryptionKeys } from '../src/store/secret-file.js'
import { SlackStore } from '../src/store/slack-store.js'
import { Store } from '../src/store/store.js'
import { FakeGitHub, GITHUB_ID, GITHUB_ORG, GITHUB_ORIGIN, GITHUB_SECRET } from './fake-github.js'
import { FakeOrca } from './fake-orca.js'
import { APP, BOT, CHANNEL, FakeSlack, TEAM } from './fake-slack.js'
import { TOKENS, until } from './slack-harness.js'

const MAIN = fileURLToPath(new URL('../src/cli/main.js', import.meta.url))
const KEY = randomBytes(32).toString('base64')
const OTHER_KEY = randomBytes(32).toString('base64')
// Each with a character that base64 doesn't have, or ciphertext would match now and then.
const SECRETS = /xox[a-z]-|xapp-|-secret|secret-|gh[or]_/
const PENDING = { id: 'A0PENDING', clientId: 'client', clientSecret: 'client-secret', token: 'xapp-secret-pending' }
const GITHUB = { token: 'gho_first', refresh: { token: 'ghr_first', accessUntil: 1 } }
const withKey = (key: string, previous?: string) => ({
  ORCA_CONNECTOR_ENCRYPTION_KEY: key,
  ...(previous && { ORCA_CONNECTOR_ENCRYPTION_KEY_PREVIOUS: previous })
})

// Kills the process, or fills the disk, at the nth replacement of a token file: `write` halfway through the
// new file, `before` it takes the old one's place, `after` that. `any locked` lets every write through that is made
// inside a transaction of the database, and fails the others.
const FAULT = `data:text/javascript,${encodeURIComponent(`
  import fs from 'node:fs'
  import { syncBuiltinESMExports } from 'node:module'
  import { DatabaseSync } from 'node:sqlite'
  const [nth, when] = process.env.TEST_FAULT.split(' ')
  const { writeFileSync, renameSync } = fs
  let writes = 0
  const die = () => process.kill(process.pid, 'SIGKILL')
  fs.writeFileSync = (file, text, options) => {
    const hit = String(file).endsWith('.new') && ++writes === Number(nth)
    if (when === 'locked' && String(file).endsWith('.new')) {
      const other = new DatabaseSync(file.replace(/\\.(slack|github)\\.json\\.new$/, ''))
      let locked = false
      try { other.exec('BEGIN IMMEDIATE') } catch { locked = true }
      other.close()
      if (!locked) throw Object.assign(new Error('not in a transaction'), { code: 'UNLOCKED' })
    }
    if (hit && (when === 'write' || when === 'full')) {
      writeFileSync(file, text.slice(0, text.length / 2), options)
      if (when === 'write') die()
      throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
    }
    writeFileSync(file, text, options)
  }
  fs.renameSync = (from, to) => {
    const hit = String(from).endsWith('.new') && writes === Number(nth)
    if (hit && when === 'before') die()
    renameSync(from, to)
    if (hit && when === 'after') die()
  }
  syncBuiltinESMExports()
`)}`

/** A volume an earlier version left: bot-1 in Slack, bot-2's app waiting for its install, and a GitHub member. */
async function volume(t: TestContext) {
  const slack = await new FakeSlack().start()
  const dir = mkdtempSync(join(tmpdir(), 'orca-connector-encryption-'))
  const db = join(dir, 'connector.db')
  const store = new Store(db)
  const token = store.issueToken('desk')
  const computer = store.authenticate(token)!
  store.addBot('bot-1', 'desk', 'U0OWNER')
  store.addBot('bot-2', 'desk', 'U0OWNER')
  const app = { teamId: TEAM, teamName: 'Home', appId: APP, botUserId: BOT, onlyOwner: true, channels: [CHANNEL] }
  new SlackStore(store).setApp('bot-1', app)
  const pending = {
    computer, epoch: store.tokenEpoch(computer)!, teamId: TEAM, userId: 'U0OWNER', name: 'Two', app: PENDING,
    redirectUri: 'http://localhost:8787/slack/oauth/callback'
  }
  store.close()
  const paths = [`${db}.slack.json`, `${db}.github.json`] as const
  // As v0.3.0 writes them.
  const open = [
    `${JSON.stringify({ 'bot-1': TOKENS, 'bot-2': { pending } }, null, 2)}\n`,
    `${JSON.stringify({ 10: GITHUB })}\n`
  ]
  paths.forEach((path, index) => writeFileSync(path, open[index]!))
  const bytes = () => paths.map((path) => readFileSync(path, 'utf8'))
  const children = new Set<ChildProcess>()
  t.after(async () => {
    children.forEach((child) => child.kill('SIGKILL'))
    slack.stop()
    rmSync(dir, { recursive: true })
  })

  const start = (args: string[], env: Record<string, string>, fault = '') => {
    const child = spawn(process.execPath, [...(fault ? ['--import', FAULT] : []), MAIN, ...args, '--db', db], {
      env: { PATH: process.env.PATH, NODE_NO_WARNINGS: '1', ORCA_CONNECTOR_SLACK_API: slack.url, TEST_FAULT: fault, ...env }
    })
    children.add(child)
    const said = { out: '', err: '' }
    child.stdout.on('data', (data) => (said.out += data))
    child.stderr.on('data', (data) => (said.err += data))
    return { child, said }
  }
  /** Runs a command, or a server that ends by itself, to its end. */
  const run = async (args: string[], env: Record<string, string> = {}, { input = '', fault = '' } = {}) => {
    const { child, said } = start(args, env, fault)
    // A server that should have refused to start must fail the test, not hold it.
    const late = setTimeout(() => child.kill('SIGTERM'), 15_000)
    t.after(() => clearTimeout(late))
    child.stdin.end(input)
    const [code, signal] = await once(child, 'close')
    clearTimeout(late)
    return { ...said, code: code as number | null, signal: signal as string | null }
  }
  const serve = async (env: Record<string, string> = {}, ...flags: string[]) => {
    const { child, said } = start(['serve', '--port', '0', ...flags], env, env.TEST_FAULT)
    const closed = once(child, 'close')
    const lines = createInterface({ input: child.stdout })
    const ports: Record<string, number> = {}
    for await (const line of lines) {
      const { event, port } = JSON.parse(line)
      ports[event] = port
      if (event === 'listening') break
    }
    assert.ok(ports.listening, said.err)
    return {
      origin: `http://127.0.0.1:${ports.listening}`,
      metrics: `http://127.0.0.1:${ports['metrics-listening']}/metrics`,
      said,
      stop: async () => {
        child.kill('SIGTERM')
        await closed
        assert.deepEqual([child.exitCode, said.err], [0, ''])
      }
    }
  }
  return {
    slack, dir, db, token, paths, open, bytes, run, serve,
    store: <T>(look: (store: Store) => T): T => {
      const store = new Store(db)
      try {
        return look(store)
      } finally {
        store.close()
      }
    },
    /** What the files hold for someone with this key. */
    kept: (key: string) => {
      const keys = encryptionKeys(withKey(key))
      const slackFile = new TokenFile(paths[0], keys)
      return [slackFile.read(), slackFile.pending(), new GitHubTokens(paths[1], keys).read()]
    },
    whole: [{ 'bot-1': TOKENS }, { 'bot-2': pending }, { 10: GITHUB }],
    noneOpen: () => {
      const files = readdirSync(dir)
      for (const name of files) {
        assert.doesNotMatch(readFileSync(join(dir, name), 'latin1'), SECRETS, name)
        assert.equal(statSync(join(dir, name)).mode & 0o777, 0o600, name)
      }
      return files
    }
  }
}

test('the key is exactly 32 bytes in base64, from one place, and is never quoted', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-connector-key-'))
  t.after(() => rmSync(dir, { recursive: true }))
  const file = join(dir, 'key')
  writeFileSync(file, `${KEY}\n`)
  const NAME = 'ORCA_CONNECTOR_ENCRYPTION_KEY'
  const bytes = Buffer.from(KEY, 'base64')
  assert.deepEqual(encryptionKeys({}), [])
  assert.deepEqual(encryptionKeys({ [NAME]: KEY }), [bytes])
  assert.deepEqual(encryptionKeys({ [`${NAME}_FILE`]: file }), [bytes])
  assert.deepEqual(encryptionKeys({ [NAME]: OTHER_KEY, [`${NAME}_PREVIOUS`]: KEY }), [Buffer.from(OTHER_KEY, 'base64'), bytes])
  const refused = (env: Record<string, string>, why: RegExp) =>
    assert.throws(() => encryptionKeys(env), ({ message }: Error) => {
      assert.match(message, why)
      Object.values(env).forEach((value) => assert.ok(!value || !message.includes(value)))
      return true
    })
  refused({ [NAME]: KEY, [`${NAME}_FILE`]: file }, /not both/)
  refused({ [`${NAME}_FILE`]: join(dir, 'missing') }, /Cannot read the file/)
  refused({ [`${NAME}_FILE`]: '' }, /Cannot read the file/)
  refused({ [`${NAME}_PREVIOUS`]: KEY }, /set the new one too/)
  assert.deepEqual(encryptionKeys({ [NAME]: OTHER_KEY, [`${NAME}_PREVIOUS_FILE`]: file }), [Buffer.from(OTHER_KEY, 'base64'), bytes])
  refused({ [`${NAME}_PREVIOUS_FILE`]: file }, /set the new one too/)
  refused({ [NAME]: OTHER_KEY, [`${NAME}_PREVIOUS`]: KEY, [`${NAME}_PREVIOUS_FILE`]: file }, /_PREVIOUS or .*_PREVIOUS_FILE, not both/)
  refused({ [NAME]: OTHER_KEY, [`${NAME}_PREVIOUS_FILE`]: join(dir, 'missing') }, /Cannot read the file that .*_PREVIOUS_FILE names/)
  refused({ [NAME]: KEY, [`${NAME}_PREVIOUS`]: 'old password' }, /_PREVIOUS must hold exactly 32 bytes/)
  const wrong = ['', 'correct horse battery staple', bytes.toString('hex'), randomBytes(31).toString('base64'),
    randomBytes(33).toString('base64'), KEY.slice(0, -1), `${KEY.slice(0, 20)} ${KEY.slice(20)}`, Buffer.alloc(32, 255).toString('base64url')]
  for (const key of wrong) {
    refused({ [NAME]: key }, /exactly 32 bytes in base64.*openssl rand -base64 32/)
  }
  writeFileSync(file, 'a password')
  refused({ [`${NAME}_FILE`]: file }, /_FILE names must hold exactly 32 bytes/)
})

test('without a key the files are written byte for byte as before, and encryption is never mentioned', async (t) => {
  const { db, paths, open, bytes, run, serve, slack } = await volume(t)
  // One that a killed server left is not this feature's to touch.
  writeFileSync(`${paths[1]}.0123456789abcdef.new`, 'left')
  const server = await serve()
  await until('connected', () => slack.sockets.size === 1)
  await server.stop()
  assert.deepEqual(bytes(), open)
  assert.equal(readFileSync(`${paths[1]}.0123456789abcdef.new`, 'utf8'), 'left')
  assert.doesNotMatch(server.said.out, /encrypt/i)

  assert.equal((await run(['slack', 'remove', 'bot-1'])).code, 0)
  const github = new GitHubTokens(paths[1])
  github.set(11, { token: 'gho_second' })
  const { 'bot-2': waiting } = JSON.parse(open[0]!)
  assert.deepEqual(bytes(), [
    `${JSON.stringify({ 'bot-2': waiting }, null, 2)}\n`,
    '{"10":{"token":"gho_first","refresh":{"token":"ghr_first","accessUntil":1}},"11":{"token":"gho_second"}}\n'
  ])
  // Damage to an open file says and does what it did.
  writeFileSync(paths[0], '{"bot-1":')
  const { code, err } = await run(['serve', '--port', '0'])
  assert.deepEqual([code, err], [1, `${db}.slack.json is damaged; delete it and add the bots' Slack apps again\n`])
})

test('an encrypted file names its format and key, and is refused when any byte or its place is changed', async (t) => {
  const { paths, bytes } = await volume(t)
  const keys = encryptionKeys(withKey(KEY))
  const files = [new TokenFile(paths[0], keys), new GitHubTokens(paths[1], keys)]
  files.forEach((file) => assert.ok(file.encrypt()))
  const first = bytes()
  const ids = first.map((text) => /^orca-connector-encrypted v1 ([0-9a-f]{8}) [\w+/=]+\n$/.exec(text)?.[1])
  assert.ok(ids[0] && ids[0] === ids[1])
  assert.ok(!first.join().includes(KEY.slice(0, 8)))
  assert.deepEqual(files.map((file) => file.encrypt()), [false, false], 'once')
  assert.deepEqual(bytes(), first)

  // Every write has a nonce of its own, also with the same words.
  ;(files[0] as TokenFile).set('bot-1', TOKENS)
  ;(files[1] as GitHubTokens).set(10, GITHUB)
  const second = bytes()
  const nonce = (text: string) => text.split(' ')[3]!.slice(0, 16)
  assert.equal(new Set([...first, ...second].map(nonce)).size, 4)

  const refused = (why: RegExp) =>
    files.forEach((file, index) => {
      const before = readFileSync(paths[index]!)
      const attempts = [() => file.read(), () => file.check(),
        () => (index ? (file as GitHubTokens).set(11, { token: 'gho_new' }) : (file as TokenFile).set('bot-3', TOKENS))]
      for (const attempt of attempts) {
        assert.throws(attempt, ({ message }: Error) => {
          assert.match(message, why)
          assert.doesNotMatch(message, SECRETS)
          return true
        })
      }
      assert.deepEqual(readFileSync(paths[index]!), before)
    })
  writeFileSync(paths[0], second[1]!)
  writeFileSync(paths[1], second[0]!)
  refused(/is not the (Slack|GitHub) token file/)

  const whole = second.map((text) => Buffer.from(text))
  for (let at = 0; at < Math.max(...whole.map(({ length }) => length)); at++) {
    whole.forEach((text, index) => {
      const damaged = Buffer.from(text)
      damaged[at % text.length]! ^= 1
      writeFileSync(paths[index]!, damaged)
    })
    refused(/damaged|different key|Cannot read the GitHub token file/)
  }
  // Nor are the bits of the last character that stand for nothing, however the text is padded.
  const base64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  for (const id of ['x', 'xx', 'xxx']) {
    writeFileSync(paths[0], whole[0]!)
    ;(files[0] as TokenFile).set(id, TOKENS)
    const changed = readFileSync(paths[0], 'utf8').replace(/([^=])(=*\n)$/, (_, last, rest) => base64[base64.indexOf(last) ^ 1] + rest)
    writeFileSync(paths[0], changed)
    assert.throws(() => files[0]!.read(), /damaged/, id)
  }
  for (const length of [0, 1, 30, 60, 100, 150]) {
    whole.forEach((text, index) => writeFileSync(paths[index]!, text.subarray(0, length)))
    refused(/damaged|Cannot read the GitHub token file/)
  }
})

for (const nth of [1, 2]) {
  for (const when of ['write', 'before', 'after', 'full']) {
    test(`the first start with a key, stopped at file ${nth}: ${when}`, async (t) => {
      const { paths, kept, whole, run, serve, noneOpen, slack } = await volume(t)
      // What v0.3.0 leaves when it is killed between writing a file and putting it in place.
      writeFileSync(`${paths[0]}.new`, JSON.stringify({ 'bot-1': TOKENS }))
      writeFileSync(`${paths[1]}.0123456789abcdef.new`, JSON.stringify({ 10: GITHUB }))
      const stopped = await run(['serve', '--port', '0'], withKey(KEY), { fault: `${nth} ${when}` })
      assert.deepEqual([stopped.code, stopped.signal], when === 'full' ? [1, null] : [null, 'SIGKILL'])
      assert.equal(stopped.err, when === 'full' ? 'cannot encrypt the token files: ENOSPC\n' : '')
      assert.doesNotMatch(stopped.out, SECRETS)
      assert.deepEqual(kept(KEY), whole)

      const server = await serve(withKey(KEY))
      await until('connected', () => slack.sockets.size === 1)
      assert.deepEqual(noneOpen().filter((name) => !/\.db(-wal|-shm)?$/.test(name)), ['connector.db.github.json', 'connector.db.slack.json'])
      await server.stop()
      assert.deepEqual(kept(KEY), whole)
      noneOpen()
      assert.doesNotMatch(server.said.out, SECRETS)
      assert.match(server.said.out, /"event":"token-encryption-on"/)
      const encrypted = server.said.out.split('\n').filter((line) => line.includes('"token-file-encrypted"'))
      assert.equal(encrypted.length, 3 - nth - Number(when === 'after'), 'what was left to do')
    })
  }
}

test('a wrong key, no key or a damaged file stops the server and the commands, and changes nothing', async (t) => {
  const { paths, bytes, run, serve, store, kept, whole } = await volume(t)
  await (await serve(withKey(KEY))).stop()
  const encrypted = bytes()
  const commands: [string[], string][] = [
    [['serve', '--port', '0'], ''],
    [['slack', 'add', 'bot-1', '--channel', CHANNEL], `${TOKENS.app}\n${TOKENS.bot}\n`],
    [['slack', 'remove', 'bot-1'], ''],
    [['slack', 'limit', 'bot-1', '--channel', 'C0OTHER'], ''],
    [['decrypt'], '']
  ]
  const allRefused = async (env: Record<string, string>, why: RegExp, these = commands) => {
    const before = bytes()
    const results = await Promise.all(these.map(([args, input]) => run(args, env, { input })))
    results.forEach(({ code, out, err }, index) => {
      assert.equal(code, 1, these[index]![0].join(' '))
      assert.equal(out, '')
      assert.match(err, why)
      assert.doesNotMatch(err, SECRETS)
      assert.ok(![KEY, OTHER_KEY].some((key) => err.includes(key)))
      assert.doesNotMatch(err, /\n\s+at /, 'words, not a stack')
    })
    assert.deepEqual(bytes(), before)
    assert.deepEqual(store((each) => each.bot('bot-1')?.slack?.channels), [CHANNEL], 'nor the database')
  }
  await allRefused({}, /slack\.json is encrypted and there is no key/)
  await allRefused(withKey(OTHER_KEY), /slack\.json is encrypted with a different key: its key id is [0-9a-f]{8}, not [0-9a-f]{8}/)
  await allRefused({ ORCA_CONNECTOR_ENCRYPTION_KEY: 'password' }, /exactly 32 bytes/)
  const damaged = `${encrypted[0]!.slice(0, 80)}${encrypted[0]![80] === 'A' ? 'B' : 'A'}${encrypted[0]!.slice(81)}`
  writeFileSync(paths[0], damaged)
  await allRefused(withKey(KEY), /slack\.json is encrypted, but it is damaged/)
  // Not even when it no longer looks encrypted is anyone told to delete it.
  writeFileSync(paths[0], `x${encrypted[0]!.slice(1)}`)
  await allRefused(withKey(KEY), /slack\.json is damaged; restore it from a backup\n$/)

  // The GitHub file alone also stops whoever would write either, with sign-in off, and before the other is touched.
  const forGitHub = commands.filter(([args]) => args[1] !== 'limit')
  writeFileSync(paths[0], encrypted[0]!)
  writeFileSync(paths[1], encrypted[1]!.slice(0, 80))
  await allRefused(withKey(KEY), /github\.json is encrypted, but it is damaged/, forGitHub)
  writeFileSync(paths[0], '{}\n')
  writeFileSync(paths[1], encrypted[1]!)
  await allRefused({}, /github\.json is encrypted and there is no key/, forGitHub)
  writeFileSync(paths[1], encrypted[0]!)
  await allRefused(withKey(KEY), /github\.json is encrypted, but .* is not the GitHub token file/, forGitHub)

  paths.forEach((path, index) => writeFileSync(path, encrypted[index]!))
  assert.deepEqual(kept(KEY), whole)
})

test('a command changes the database and a token file together or not at all, whenever the server got its key', async (t) => {
  const { paths, open, bytes, run, store, slack } = await volume(t)
  const linked = () => store((each) => Boolean(each.bot('bot-1')?.slack))
  for (const env of [{}, withKey(KEY)]) {
    const { code } = await run(['slack', 'remove', 'bot-1'], env, { fault: '1 full' })
    assert.deepEqual([code, linked(), bytes()], [1, true, open])
  }
  // The server starts with a key, and encrypts, while the command asks Slack. There are no Slack tokens yet.
  rmSync(paths[0])
  slack.meanwhile('bots.info', () => assert.ok(new GitHubTokens(paths[1], encryptionKeys(withKey(KEY))).encrypt()))
  store((each) => new SlackStore(each).removeApp('bot-1'))
  const add = ['slack', 'add', 'bot-1', '--channel', CHANNEL]
  const input = `${TOKENS.app} ${TOKENS.bot}`
  for (const calls of [1, 1]) {
    // The second time it is refused before Slack is asked.
    const { code, err } = await run(add, {}, { input })
    assert.deepEqual([code, /github\.json is encrypted and there is no key/.test(err)], [1, true])
    assert.deepEqual([existsSync(paths[0]), linked(), slack.callsTo('bots.info').length], [false, false, calls])
  }
  assert.equal((await run(add, withKey(KEY), { input, fault: 'any locked' })).code, 0)
  assert.equal((await run(['slack', 'remove', 'bot-1'], withKey(KEY), { fault: 'any locked' })).code, 0)
  assert.doesNotMatch(bytes().join(), SECRETS)
})

test('the server encrypts inside a transaction, so that no command writes meanwhile', async (t) => {
  const { serve, kept, whole } = await volume(t)
  await (await serve({ ...withKey(KEY), TEST_FAULT: 'any locked' })).stop()
  assert.deepEqual(kept(KEY), whole)
})

test('only what an earlier version left is deleted, and nothing is written through a planted link', async (t) => {
  const { dir, paths, open, bytes, run, kept, whole } = await volume(t)
  const left = [`${paths[0]}.new`, `${paths[1]}.0123456789abcdef.new`]
  const others = ['.backup.new', '.my notes.new', '.0123456789ABCDEF.new', '.0123456789abcde.new', '.new.old'].map((end) => paths[0] + end)
  const folder = `${paths[0]}.0123456789abcdef.new`
  const target = join(dir, 'another file')
  mkdirSync(folder)
  others.forEach((path) => writeFileSync(path, 'mine'))
  writeFileSync(target, 'mine')
  symlinkSync(target, left[0]!)
  writeFileSync(left[1]!, open[1]!)
  const keys = encryptionKeys(withKey(KEY))
  assert.ok(new TokenFile(paths[0], keys).encrypt())
  assert.ok(new GitHubTokens(paths[1], keys).encrypt())
  assert.deepEqual([...others, target].map((path) => readFileSync(path, 'utf8')), Array(others.length + 1).fill('mine'))
  assert.deepEqual([existsSync(folder), ...left.map((path) => existsSync(path))], [true, false, false])
  assert.deepEqual(kept(KEY), whole)
  assert.doesNotMatch(bytes().join(), SECRETS)

  // A token file that is a link itself: the server would encrypt a copy and leave the tokens where they are.
  for (const index of [0, 1]) {
    writeFileSync(target, open[index]!)
    rmSync(paths[index]!)
    symlinkSync(target, paths[index]!)
    for (const args of [['serve', '--port', '0'], ['slack', 'remove', 'bot-1'], ['decrypt']]) {
      const { code, err } = await run(args, withKey(KEY))
      assert.deepEqual([code, /json is a symbolic link/.test(err), /\n\s+at /.test(err)], [1, true, false], args[0])
    }
    assert.ok(lstatSync(paths[index]!).isSymbolicLink())
    assert.equal(readFileSync(target, 'utf8'), open[index])
    rmSync(paths[index]!)
    writeFileSync(paths[index]!, open[index]!)
  }
  // Without a key it is as it was.
  rmSync(paths[0])
  writeFileSync(target, open[0]!)
  symlinkSync(target, paths[0])
  assert.equal((await run(['slack', 'remove', 'bot-1'])).code, 0)
  assert.deepEqual([lstatSync(paths[0]).isSymbolicLink(), readFileSync(target, 'utf8')], [false, open[0]])
  assert.equal(bytes()[1], open[1])
})

test('a token in the wrong place of an open file is not quoted', async (t) => {
  const { paths, run } = await volume(t)
  for (const [text, env] of [[`{"bot-1":"${TOKENS.bot}"}`, {}], [`"${TOKENS.bot}"`, {}], [`{"bot-1":"${TOKENS.bot}"}`, withKey(KEY)]] as const) {
    writeFileSync(paths[0], text)
    for (const args of [['serve', '--port', '0'], ['slack', 'remove', 'bot-1']]) {
      const { code, out, err } = await run([...args], env)
      assert.deepEqual([code, out], [1, ''])
      assert.match(err, /^\S+slack\.json is damaged; [^\n]+\n$/)
      assert.doesNotMatch(err, SECRETS)
    }
    assert.equal(readFileSync(paths[0], 'utf8'), text)
  }
})

test('a server that can no longer read the file still ends what is overdue', async (t) => {
  const { db, paths, serve, store } = await volume(t)
  store((each) => {
    each.addBot('test-bot', 'desk', 'U0OWNER', true)
    each.setConnected(1, 'test-bot', true)
    each.run("UPDATE bots SET agent = 'claude' WHERE id = 'test-bot'")
  })
  // Its minute passes at once.
  const hurry = 'const real = setInterval; globalThis.setInterval = (run, ms, ...rest) => real(run, ms === 60000 ? 50 : ms, ...rest)'
  const server = await serve({ NODE_OPTIONS: `--import data:text/javascript,${encodeURIComponent(hurry)}` })
  // Its start is over, which reads the file too.
  await until('connected', () => server.said.out.includes('"slack-connected"'))
  assert.ok(new TokenFile(paths[0], encryptionKeys(withKey(KEY))).encrypt())
  await until('refused', () => server.said.out.includes('"event":"error"'))
  store((each) => {
    each.ask({ botId: 'test-bot', userId: 'U0OWNER', text: 'hello', conversation: undefined }, Date.now())
    each.run('UPDATE deliveries SET expires_at = 1')
  })
  // Only reads: a Store takes the lock that the server waits for.
  const reader = new DatabaseSync(db, { readOnly: true })
  t.after(() => reader.close())
  const state = reader.prepare('SELECT state FROM deliveries')
  await until('expired', () => state.get()!.state === 'expired')
  await server.stop()
})

test('the key is changed by one start with both, killed on the way and repeated', async (t) => {
  const { bytes, run, serve, kept, whole, noneOpen } = await volume(t)
  await (await serve(withKey(KEY))).stop()
  const both = withKey(OTHER_KEY, KEY)
  for (const fault of ['1 before', '1 after']) {
    assert.equal((await run(['serve', '--port', '0'], both, { fault })).signal, 'SIGKILL')
    // Between the two files neither key is enough, and nothing is lost.
    if (fault === '1 after') {
      for (const key of [KEY, OTHER_KEY]) {
        const { code, err } = await run(['serve', '--port', '0'], withKey(key))
        assert.deepEqual([code, /with a different key.*_PREVIOUS/.test(err)], [1, true])
      }
    }
  }
  // A command given both can also read and write meanwhile.
  assert.equal((await run(['slack', 'remove', 'no-bot'], both)).code, 0)
  await (await serve(both)).stop()
  noneOpen()
  assert.equal(new Set(bytes().map((text) => text.split(' ')[2])).size, 1, 'both files are under one key')
  assert.deepEqual(kept(OTHER_KEY), whole)
  assert.throws(() => kept(KEY), /different key/)
  await (await serve(withKey(OTHER_KEY))).stop()
  assert.deepEqual(kept(OTHER_KEY), whole)
})

test('one command puts the files back byte for byte, killed on the way and repeated', async (t) => {
  const { bytes, open, run, serve, slack } = await volume(t)
  await (await serve(withKey(KEY))).stop()
  for (const fault of ['1 write', '1 before', '1 after', '1 write']) {
    assert.equal((await run(['decrypt'], withKey(KEY), { fault })).signal, 'SIGKILL')
  }
  const last = await run(['decrypt'], withKey(KEY))
  assert.deepEqual([last.code, JSON.parse(last.out).decrypted.length], [0, 1])
  assert.doesNotMatch(last.out + last.err, SECRETS)
  assert.deepEqual(bytes(), open)
  assert.deepEqual(JSON.parse((await run(['decrypt'])).out), { decrypted: [] })
  const connections = slack.callsTo('apps.connections.open').length
  const server = await serve()
  await until('connected without a key', () => slack.callsTo('apps.connections.open').length > connections)
  await server.stop()
  assert.deepEqual(bytes(), open)
})

test('commands at the same time as the server lose none of each other’s writes', { timeout: 60_000 }, async (t) => {
  const { db, run, serve, kept, store, token, slack, noneOpen } = await volume(t)
  const ids = ['x-1', 'x-2', 'x-3', 'x-4']
  store((each) => {
    ids.forEach((id, index) => {
      each.addBot(id, 'desk', 'U0OWNER')
      const app = { teamId: TEAM, teamName: 'Home', appId: `A0X${index}`, botUserId: BOT, onlyOwner: true, channels: [] }
      new SlackStore(each).setApp(id, app)
      each.tx(() => new TokenFile(`${db}.slack.json`).set(id, TOKENS))
    })
  })
  const server = await serve(withKey(KEY))
  const orca = new FakeOrca(server.origin, token, [{ id: 'new-bot', members: [] }])
  await orca.hello()
  const grant = { v: 1, refreshToken: 'xoxe-1-secret-refresh' }
  assert.ok((await orca.call('POST', '/v1/connector/slack/grants', grant, { safeParse: (data: unknown) => ({ success: true, data }) })).ok)
  const results = await Promise.all([
    ...ids.map((id) => run(['slack', 'remove', id], withKey(KEY))),
    ...[1, 2, 3].map(() => orca.call('POST', '/v1/connector/bots/new-bot/slack/apps', { v: 1, teamId: TEAM },
      { safeParse: (data: unknown) => ({ success: true, data }) }))
  ])
  assert.deepEqual(results.slice(0, 4).map((result) => (result as { code: number }).code), [0, 0, 0, 0])
  assert.equal(slack.made.length, 1)
  const [tokens, pending] = kept(KEY)
  assert.deepEqual([tokens, Object.keys(pending!).sort()], [{ 'bot-1': TOKENS }, ['bot-2', 'new-bot']])
  await server.stop()
  noneOpen()
})

test('with GitHub sign-in and Connect Slack from start to end, no file, log or metric has a usable token', { timeout: 60_000 }, async (t) => {
  const { dir, paths, run, serve, token, slack, noneOpen, kept, store } = await volume(t)
  const github = await new FakeGitHub().start()
  t.after(() => github.stop())
  const person = github.add(20, 'member')
  github.expiring(person)
  const toFake = `data:text/javascript,${encodeURIComponent(`
    const real = globalThis.fetch
    globalThis.fetch = (input, options) => {
      const url = new URL(input)
      return real(/(^|\\.)github\\.com$/.test(url.hostname) ? '${github.origin}' + url.pathname + url.search : input, options)
    }
  `)}`
  const env = {
    ...withKey(KEY),
    NODE_OPTIONS: `--import ${toFake}`,
    ORCA_CONNECTOR_GITHUB_CLIENT_ID: GITHUB_ID,
    ORCA_CONNECTOR_GITHUB_CLIENT_SECRET: GITHUB_SECRET,
    ORCA_CONNECTOR_GITHUB_ORGS: GITHUB_ORG
  }
  const flags = ['--public-url', GITHUB_ORIGIN, '--metrics-port', '0']
  // The app Slack makes here is the first one's.
  assert.equal((await run(['slack', 'remove', 'bot-1'], withKey(KEY))).code, 0)
  let server = await serve(env, ...flags)
  const cookies = new Map<string, string>()
  const visit = async (path: string, form?: Record<string, string>) => {
    const response = await fetch(server.origin + path, {
      redirect: 'manual',
      headers: { cookie: [...cookies].map((pair) => pair.join('=')).join('; '), ...(form && { origin: GITHUB_ORIGIN }) },
      ...(form && { method: 'POST', body: new URLSearchParams(form) })
    })
    for (const line of response.headers.getSetCookie()) {
      const [name = '', value = ''] = line.split(';')[0]!.split(/=(.*)/)
      cookies.set(name, value)
    }
    return { status: response.status, html: await response.text(), location: response.headers.get('location') ?? '' }
  }
  const csrf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)![1]!
  const begun = await visit('/computers', { action: 'sign-in', csrf: csrf((await visit('/computers')).html) })
  const approval = github.approve(begun.location, person)
  noneOpen()
  assert.equal((await visit(approval.pathname + approval.search)).status, 303)
  noneOpen()

  const any = { safeParse: (data: unknown) => ({ success: true, data }) }
  const orca = new FakeOrca(server.origin, token, [{ id: 'new-bot', members: [] }])
  await orca.hello()
  const apps = '/v1/connector/bots/new-bot/slack/apps'
  assert.ok((await orca.call('POST', '/v1/connector/slack/grants', { v: 1, refreshToken: 'xoxe-1-secret-refresh' }, any)).ok)
  noneOpen()
  const made = await orca.call('POST', apps, { v: 1, teamId: TEAM }, any)
  assert.ok(made.ok)
  noneOpen()
  const back = new URL(slack.approve(made.value.authorizeUrl))
  assert.equal((await visit(back.pathname + back.search)).status, 200)
  // Not only a socket: the install opens one of its own to see whose app it is.
  await until('connected', () => server.said.out.includes('"slack-connected"'))
  slack.app = slack.socketApp = 'A0HAND'
  const added = await run(['slack', 'add', 'bot-2', '--channel', CHANNEL], withKey(KEY), { input: `${TOKENS.app} ${TOKENS.bot}` })
  assert.equal(added.code, 0, added.err)
  // SQLite's log and shared memory are among them while the server runs.
  assert.ok(noneOpen().some((name) => name.endsWith('-wal')))
  const metrics = await (await fetch(server.metrics)).text()
  assert.match(metrics, /orca_connector_slack_connected\{bot="new-bot"\} 1/)
  const [tokens, , members] = kept(KEY)
  assert.deepEqual([Object.keys(tokens!).sort(), Object.keys(members!)], [['bot-2', 'new-bot'], ['10', '20']])
  const secrets = [...slack.made.map(({ secret }) => secret), ...slack.calls.map((call) => call.token), person.token,
    person.refresh!.token, GITHUB_SECRET, KEY, token, approval.searchParams.get('code')!, back.searchParams.get('code')!,
    back.searchParams.get('state')!].filter(Boolean)
  const clean = (text: string, where: string) => secrets.forEach((secret) => assert.ok(!text.includes(secret), where))
  const everything = (when: string) => {
    readdirSync(dir).forEach((name) => clean(readFileSync(join(dir, name), 'latin1'), `${name} ${when}`))
    clean(server.said.out + added.out + added.err + metrics, `output ${when}`)
    assert.doesNotMatch(server.said.out, SECRETS)
  }
  everything('while it runs')
  await server.stop()
  everything('after it stopped')

  // A lost key: the files go, and each bot is taken out of Slack and connected again.
  paths.forEach((path) => rmSync(path))
  server = await serve({ ...env, ...withKey(OTHER_KEY) }, ...flags)
  orca.origin = server.origin
  await orca.hello()
  assert.ok((await orca.call('DELETE', '/v1/connector/bots/new-bot/slack')).ok)
  slack.refreshTokens.set('xoxe-1-secret-refresh', 'U0OWNER')
  assert.ok((await orca.call('POST', '/v1/connector/slack/grants', { v: 1, refreshToken: 'xoxe-1-secret-refresh' }, any)).ok)
  const again = await orca.call('POST', apps, { v: 1, teamId: TEAM }, any)
  assert.ok(again.ok)
  const landed = new URL(slack.approve(again.value.authorizeUrl))
  assert.equal((await visit(landed.pathname + landed.search)).status, 200)
  assert.deepEqual(Object.keys(kept(OTHER_KEY)[0]!), ['new-bot'])
  assert.equal(store((each) => new GitHubStore(each).member(20)?.suspended), 0)
  await server.stop()
  noneOpen()
})
