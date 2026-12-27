// One token, one computer: a second one is refused, and nothing the first one does locks it out.
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { FakeOrca } from './fake-orca.js'
import { connectOrca, startServer } from './harness.js'

type Server = Awaited<ReturnType<typeof startServer>>
const MINUTE = 60_000

/** Another Orca with the same token, which has bots of its own. */
function secondOrca(server: Server, hostName = 'laptop', bots = [{ id: 'bot-2', members: [] as string[] }]) {
  const orca = new FakeOrca(server.origin, server.token, bots)
  orca.hostName = hostName
  return orca
}
async function refusal(orca: FakeOrca): Promise<string> {
  const said = await orca.sayHello()
  assert.ok(!said.ok, 'refused')
  assert.deepEqual([said.status, said.error], [409, 'token_in_use'])
  // Orca drops a longer one, and reads it as undefined.
  assert.ok(said.message)
  return said.message
}
const clashes = (server: Server) => server.logs.filter((line) => line.includes('token-in-use'))

test('a second computer is refused in words, and the first one keeps receiving', async (t) => {
  const server = await startServer(t)
  const first = await connectOrca(server)
  const second = secondOrca(server)
  assert.match(await refusal(second), /“example”.*own token.*“token revoke”.*“desk”/)
  server.ask('still there?')
  const [start] = await first.deliveries()
  assert.equal(start!.prompt, 'still there?')
  await first.accept(start!)

  // A quiet first computer may be asleep.
  server.clock.ahead += 30 * 24 * 60 * MINUTE
  await refusal(second)
  await refusal(secondOrca(server, 'laptop', []))
  await first.hello()
})

test('the refusal is logged once with both names, however often Orca tries', async (t) => {
  const server = await startServer(t)
  const first = await connectOrca(server)
  const [second, third] = [secondOrca(server), secondOrca(server, 'tower', [{ id: 'bot-3', members: [] }])]
  for (let i = 0; i < 20; i++) {
    await refusal(second)
    await refusal(third)
    await first.hello()
  }
  assert.deepEqual(clashes(server).map((line) => JSON.parse(line)), [
    { event: 'token-in-use', computer: 1, name: 'desk', usedBy: 'example', refused: 'laptop' },
    { event: 'token-in-use', computer: 1, name: 'desk', usedBy: 'example', refused: 'tower' }
  ])
})

test('the same computer gets in after a restart, an update, a rename and a server restart', async (t) => {
  const server = await startServer(t)
  const first = await connectOrca(server)
  const again = async (change: Partial<FakeOrca>) => {
    const orca = Object.assign(new FakeOrca(server.origin, server.token), change)
    await orca.hello()
    server.ask('go on')
    assert.equal((await orca.deliveries()).length, 1)
  }
  await again({})
  await again({ orcaVersion: '1.5.0' })
  await again({ hostName: 'renamed', orcaVersion: '1.5.0' })
  await server.crash()
  await again({ hostName: 'renamed again' })
  assert.deepEqual(clashes(server), [])
  first.origin = server.origin
  await refusal(secondOrca(server))
})

test('deleting the only connected bot, or adding one, is no second computer', async (t) => {
  const server = await startServer(t)
  const first = await connectOrca(server)
  first.bots.push({ id: 'bot-3', members: [] })
  await first.hello()
  await server.crash()
  first.origin = server.origin
  first.bots.shift()
  first.hostName = 'renamed'
  await first.hello()
  assert.deepEqual(clashes(server), [])
})

test('a computer of the same name gets in once the first is quiet, or without bots', async (t) => {
  const server = await startServer(t)
  const first = await connectOrca(server)
  // Bots turned off, and on again.
  await secondOrca(server, 'example', []).hello()
  await first.hello()
  const reinstalled = secondOrca(server, 'example')
  assert.match(await refusal(reinstalled), /wait 3 minutes/)
  server.clock.ahead += 2 * MINUTE
  await first.poll()
  server.clock.ahead += 2 * MINUTE
  await refusal(reinstalled)
  server.clock.ahead += 2 * MINUTE
  await reinstalled.hello()
})

test('a new token puts another computer in the place of the first', async (t) => {
  const server = await startServer(t)
  const first = await connectOrca(server)
  await refusal(secondOrca(server))
  server.store.revokeToken('desk')
  const token = server.store.issueToken('desk')
  const second = Object.assign(new FakeOrca(server.origin, token, [{ id: 'bot-2', members: [] }]), { hostName: 'laptop' })
  await second.hello()
  assert.ok((await second.poll()).ok)
  const old = await first.sayHello()
  assert.ok(!old.ok && old.status === 401)
  // The bots of the first are still the computer's, for when one that has them comes back.
  assert.equal(server.store.bot('bot-1')!.connected, true)
  assert.equal(server.store.bot('bot-1')!.agent, null)
})

test('a hello that leaves its bots out is refused from another computer, not from the same one', async (t) => {
  const server = await startServer(t)
  const first = await connectOrca(server)
  const second = Object.assign(secondOrca(server), { leavesBotsOut: true })
  await refusal(second)
  assert.ok((await first.poll()).ok)
  await Object.assign(new FakeOrca(server.origin, server.token), { leavesBotsOut: true }).hello()
  assert.equal(server.store.bot('bot-1')!.agent, 'claude')
})

test('only the latest 100 refusals are kept', async (t) => {
  const server = await startServer(t)
  await connectOrca(server)
  const from = (n: number) => refusal(secondOrca(server, `host-${n}`))
  for (let n = 0; n <= 100; n++) {
    await from(n)
  }
  assert.equal(clashes(server).length, 101)
  await from(100)
  assert.equal(clashes(server).length, 101)
  // The oldest was let go, so it is news again.
  await from(0)
  assert.equal(clashes(server).length, 102)
})

test('a token replaced while the version before ran lets another computer in', async (t) => {
  const server = await startServer(t)
  await connectOrca(server)
  await refusal(secondOrca(server))
  // As that version does it, which doesn't know computer_hosts.
  const old = new DatabaseSync(server.path)
  old.exec(`UPDATE computers SET token_hash = NULL, hello_rev = hello_rev + 1 WHERE name = 'desk'`)
  old.close()
  const token = server.store.issueToken('desk')
  await server.crash()
  const second = new FakeOrca(server.origin, token, [{ id: 'bot-2', members: [] }])
  second.hostName = 'laptop'
  await second.hello()
})

test('a database of the version before is guarded at once, and that version still opens this one', async (t) => {
  const server = await startServer(t)
  await connectOrca(server)
  const raw = <T>(run: (db: DatabaseSync) => T): T => {
    const db = new DatabaseSync(server.path)
    try {
      return run(db)
    } finally {
      db.close()
    }
  }
  // The version before opens nothing with a higher number, and knows no such table.
  assert.equal(raw((db) => db.prepare('PRAGMA user_version').get()!.user_version), 2)
  raw((db) => db.exec('DROP TABLE computer_hosts'))
  await server.crash()
  assert.match(await refusal(secondOrca(server)), /^Another computer already uses this token/)
  await new FakeOrca(server.origin, server.token).hello()
  assert.match(await refusal(secondOrca(server)), /“example”/)

  // The way out works there too, before any hello.
  raw((db) => db.exec('DROP TABLE computer_hosts'))
  await server.crash()
  server.store.revokeToken('desk')
  const next = new FakeOrca(server.origin, server.store.issueToken('desk'), [{ id: 'bot-2', members: [] }])
  await next.hello()
})
