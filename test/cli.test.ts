import assert from 'node:assert/strict'
import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { connectOrca } from './harness.js'

const MAIN = fileURLToPath(new URL('../src/cli/main.js', import.meta.url))
const exec = promisify(execFile)

test('end to end through the command line, across a killed server', { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-connector-cli-'))
  const db = join(dir, 'connector.db')
  const cli = async (...args: string[]) =>
    (await exec(process.execPath, [MAIN, ...args, '--db', db])).stdout.trim()
  let server: ChildProcess | undefined
  t.after(() => {
    server?.kill('SIGKILL')
    rmSync(dir, { recursive: true })
  })
  const serve = async (): Promise<string> => {
    server = spawn(process.execPath, [MAIN, 'serve', '--port', '0', '--db', db], {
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

  const token = await cli('token', 'issue', 'desk')
  await cli('bot', 'add', 'bot-1', '--computer', 'desk', '--owner', 'U0OWNER')
  assert.equal(statSync(db).mode & 0o077, 0, 'only its owner may read the database')

  const orca = await connectOrca({ origin: await serve(), token })
  const held = orca.deliveries()
  const sent = JSON.parse(await cli('send', 'bot-1', '--as', 'U0OWNER', 'hello', 'there'))
  const [start] = await held
  assert.equal(start?.prompt, 'hello there')
  await assert.rejects(cli('send', 'bot-1', '--as', 'U0STRANGER', 'hi'), /U0STRANGER may not ask bot-1/)

  // Killed after handing the message out; Orca confirms it to the next process.
  server!.kill('SIGKILL')
  await once(server!, 'exit')
  // As a file restored from a backup may be, with the log a killed server leaves beside it.
  const files = [db, `${db}-wal`, `${db}-shm`]
  files.forEach((file) => chmodSync(file, 0o644))
  orca.origin = await serve()
  // The new process may take other things, which only a hello tells.
  const old = await orca.poll()
  assert.deepEqual([old.ok, !old.ok && old.error], [false, 'hello_required'])
  await orca.hello()
  await orca.accept(start)
  assert.deepEqual(files.map((file) => statSync(file).mode & 0o777), [0o600, 0o600, 0o600])
  await orca.answer(start, 'General Kenobi.')

  const [shown] = JSON.parse(await cli('show', 'bot-1', '--conversation', sent.conversation))
  assert.deepEqual(
    [shown.deliveries.length, shown.deliveries[0].state, shown.replies.map((r: any) => r.text)],
    [1, 'done', ['General Kenobi.']]
  )

  // An option's id may start with a hyphen, as the help shows how to give.
  const { conversation } = start
  const prompt = { kind: 'question', promptId: 'q1', question: 'Which?', options: [{ id: '-x', label: 'X' }] }
  await orca.events({ kind: 'prompt', conversation, paneKey: `chat:${conversation.externalId}`, prompt })
  assert.match(await cli('--help'), /answer .* --option=<id>/)
  await cli('answer', sent.conversation, '--as', 'U0OWNER', '--option=-x')
  assert.equal((await orca.deliveries())[0]?.optionId, '-x')

  const last = orca.poll()
  setTimeout(() => server!.kill('SIGTERM'), 200)
  const stopped = await last
  assert.ok(stopped.ok)
  assert.deepEqual(stopped.value.control, { reconnect: true })
  if (server!.exitCode === null) {
    await once(server!, 'exit')
  }
  assert.equal(server!.exitCode, 0)
})
