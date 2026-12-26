// What an agent does in Slack by itself: `orca slack` and `orca bot connectors`. It works only where people
// may ask the bot, and changes only what it posted this way.
import { createHash } from 'node:crypto'
import {
  CONNECTOR_USER_CONTAINER,
  formatConnectorRef,
  isWorkspaceRef,
  parseConnectorRef,
  userRef,
  workspaceRef,
  type ConnectorActionRequest,
  type ConnectorActionResult,
  type ConnectorRefView
} from '../contract/action-messages.js'
import type { SlackApp } from '../store/store.js'
import { SlackError, type SlackAnswer } from './api.js'
import { channelTrouble, clean, LATELY_MS, MAX_POSTS_LATELY, type Member, type SlackBot } from './bot.js'
import { filesOf, hears, plainText } from './events.js'
import { withFewMentions, withoutBroadcasts } from './text.js'

export type ActionAnswer =
  | { ok: true; result: ConnectorActionResult }
  | { ok: false; refusal: string; message: string; reason?: string; scope?: string }

/** What each verb reads of its arguments; with any other it does nothing. */
const TAKES: Record<string, readonly string[]> = {
  capabilities: [],
  places: [],
  find: ['workspace'],
  check: ['join'],
  read: ['limit', 'before'],
  post: ['text', 'postId'],
  edit: ['text'],
  delete: [],
  react: ['emoji', 'remove']
}
const CHANNEL = /^[CDG][A-Z0-9]{2,31}$/
const PERSON = /^[UW][A-Z0-9]{2,31}$/
const TS = /^\d{1,16}\.\d{1,9}$/
// Slack takes 12,000 characters of Markdown in one message; what makes mentions harmless adds a few.
const MAX_TEXT = 11_000
const MAX_READ_TEXT = 4_000
const MAX_MATCHES = 20
const MAX_PEOPLE = 50
const MAX_FOUND = 100
const MAX_THREAD_PAGES = 5
const EMOJI: Record<string, string> = {
  '👍': '+1', '👎': '-1', '✅': 'white_check_mark', '❌': 'x', '👀': 'eyes', '🎉': 'tada', '❤': 'heart',
  '🚀': 'rocket', '🔥': 'fire', '👏': 'clap', '🙏': 'pray', '💯': '100', '😂': 'joy', '😄': 'smile',
  '🙂': 'slightly_smiling_face', '😕': 'confused', '🤔': 'thinking_face', '👌': 'ok_hand', '🙌': 'raised_hands',
  '👋': 'wave', '⚠': 'warning', '⏳': 'hourglass_flowing_sand', '💡': 'bulb', '🐛': 'bug'
}
const BARRED: Record<string, string> = {
  bot_is_off_here:
    'The connector server lets this bot work only in the places its operator chose, and this is not one of them. `orca bot connectors` lists them.',
  channel_not_for_bots:
    "The bot can't work there. It isn't in that channel, or the channel is archived, a group direct message, or shared with another company.",
  asker_lost_access:
    'The bot has direct messages only with people who may ask it and who wrote to it first. `orca bot connectors` lists who may.'
}

class Refusal extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly more: { reason?: string; scope?: string } = {}
  ) {
    super(message)
  }
}

/** A channel, a thread in it (`thread`) or a message (`ts`, with `thread` for one in a thread). */
type Place = { channel: string; thread?: string | undefined; ts?: string | undefined }
type Named = Place | { user: string } | { name: string; of: 'channel' | 'person' | 'any' }

/** Does one verb for a bot. Throws a SlackError when it isn't known whether Slack did it. */
export async function act(bot: SlackBot, request: ConnectorActionRequest): Promise<ActionAnswer> {
  try {
    const extra = Object.keys(request.args).filter((name) => !TAKES[request.verb]?.includes(name))
    if (!TAKES[request.verb] || extra.length) {
      const what = TAKES[request.verb] ? `\`${request.verb}\` with ${extra.join(', ')}` : `\`${request.verb}\``
      throw new Refusal('unsupported', `This connector server can't do ${what} in Slack. Nothing was done.`)
    }
    const { app } = bot
    if (!app) {
      throw new Refusal('not_connected', 'This bot has no Slack app on the connector server.')
    }
    return { ok: true, result: await new Action(bot, app, request).run() }
  } catch (error) {
    if (error instanceof Refusal) {
      return { ok: false, refusal: error.code, message: error.message, ...error.more }
    }
    if (error instanceof SlackError) {
      return { ok: false, ...explained(error) }
    }
    throw error
  }
}

/** What Slack's no means for the agent. Throws what may work, or have worked, after all. */
function explained(error: SlackError): { refusal: string; message: string; reason?: string; scope?: string } {
  const { code, needed, retryMs } = error
  if (code === 'missing_scope') {
    const scope = needed ?? 'a permission Slack did not name'
    return {
      refusal: 'missing_scope',
      message: `The bot's Slack app lacks ${scope}. Nothing was done. Its owner can add that under OAuth & Permissions at api.slack.com/apps and install the app again.`,
      reason: 'slack_missing_scope',
      ...(needed ? { scope: needed } : {})
    }
  }
  if (error.badToken) {
    return {
      refusal: 'slack_token',
      message: `Slack no longer accepts this bot's token (${code}). The connector server's operator has to add the app again.`
    }
  }
  if (retryMs) {
    return {
      refusal: 'rate_limited',
      message: `Slack takes no more of these for now. Nothing was done. Try again in ${Math.ceil(retryMs / 1000)} s.`
    }
  }
  if (error.unsure) {
    throw error
  }
  if (code === 'channel_not_found' || code === 'not_in_channel') {
    return { refusal: 'not_allowed', message: BARRED.channel_not_for_bots! }
  }
  return { refusal: 'slack_refused', message: `Slack refused it: ${code}.`, reason: `slack_${code}`.slice(0, 64) }
}

/** People the owner can put on "Who can ask": those the server would refuse anyway aren't offered. */
export async function findMembers(bot: SlackBot, query: string): Promise<{ members: Omit<Member, 'names'>[]; complete: boolean }> {
  const wanted = query.trim().replace(/^@/, '').toLowerCase()
  const { members, complete } = await bot.members()
  const found = members.filter(({ id, names }) => [id, ...names].some((each) => each.toLowerCase().includes(wanted)))
  const id = wanted.toUpperCase()
  if (!found.length && !complete && bot.app && PERSON.test(id)) {
    const { name, member } = await bot.person(bot.app, id)
    if (member) {
      found.push({ id, name: name ?? id, names: [] })
    }
  }
  found.sort((one, other) => one.name.localeCompare(other.name))
  return {
    members: found.slice(0, MAX_FOUND).map(({ names: _, ...member }) => member),
    complete: complete && found.length <= MAX_FOUND
  }
}

class Action {
  constructor(
    private readonly bot: SlackBot,
    private readonly app: SlackApp,
    private readonly request: ConnectorActionRequest
  ) {}

  async run(): Promise<ConnectorActionResult> {
    const { args, ref = '' } = this.request
    switch (this.request.verb) {
      case 'capabilities':
        return { sources: [this.capabilities()] }
      case 'places':
        return { workspaces: [await this.workspace()] }
      case 'find':
        return this.find(ref)
      case 'check':
        return this.check(await this.place(ref))
      case 'read':
        return this.read(await this.place(ref))
      case 'post':
        return this.post(await this.place(ref))
      case 'react':
        return this.react(await this.message(ref), args.emoji ?? '')
      case 'edit':
        return this.edit(await this.message(ref))
      default:
        return this.delete(await this.message(ref))
    }
  }

  // --- Where the bot is, and with whom ---

  private capabilities() {
    const yes = { status: 'yes', actor: 'bot' } as const
    const partial = (reason: string) => ({ status: 'partial', actor: 'bot', reason }) as const
    return {
      source: 'slack' as const,
      workspace: this.home(),
      verbs: {
        find: partial('people, and channels the bot is in; no search by words'),
        check: yes,
        read: partial("no files; direct messages only from the person's own chat there, or for the owner"),
        post: partial('text only; direct messages only with people who may ask'),
        react: yes,
        edit: partial('only what `orca slack post` posted'),
        delete: partial('only what `orca slack post` posted')
      }
    }
  }

  private home(): ConnectorRefView {
    const { teamId, teamName } = this.app
    return { ref: formatConnectorRef(workspaceRef('slack', teamId)), label: teamName.slice(0, 100) || teamId }
  }

  private async workspace() {
    const { bot, app } = this
    const { channels } = await bot.channels(app)
    const { owner, others, onlyOwner } = bot.askers()
    const alone = onlyOwner ? ', and no one else, whoever Orca lists' : ''
    const people = await Promise.all(
      [owner, ...others.slice(0, MAX_PEOPLE)].map(async (id) => ({ id, ...(await bot.person(app, id)) }))
    )
    const home = this.home()
    return {
      ...home,
      label: others.length > MAX_PEOPLE ? `${home.label} (${others.length - MAX_PEOPLE} more people may ask)` : home.label,
      source: 'slack' as const,
      places: [
        ...channels.filter((info) => !info.is_im).map((info) => this.view({ channel: String(info.id) }, `#${clean(String(info.name ?? info.id))}`)),
        // Being listed isn't enough: guests and people of other companies are refused.
        ...people
          .filter(({ member }) => member)
          .map(({ id, name }) => this.personView(id, `${name ?? id}: may ask${id === owner ? `, the owner${alone}` : ''}`))
      ]
    }
  }

  // --- Finding a place ---

  private view({ channel, thread, ts }: Place, label: string): ConnectorRefView {
    return {
      ref: formatConnectorRef({
        source: 'slack',
        workspaceId: this.app.teamId,
        containerId: channel,
        ...(thread ? { threadId: thread } : {}),
        ...(ts ? { messageId: ts } : {})
      }),
      label: label.slice(0, 200)
    }
  }

  private personView(id: string, label: string): ConnectorRefView {
    return { ref: formatConnectorRef(userRef('slack', this.app.teamId, id)), label: `@${label}`.slice(0, 200) }
  }

  /** What an input names: a ref, a link, an id, or a name yet to be looked up. */
  private named(input: string): Named {
    const raw = input.trim()
    const bad = new Refusal('not_found', `Not a Slack place or message: ${raw.slice(0, 100)}`)
    if (raw.startsWith('slack:')) {
      const ref = parseConnectorRef(raw)
      if (!ref || isWorkspaceRef(ref)) {
        throw bad
      }
      if (ref.workspaceId !== this.app.teamId) {
        throw new Refusal('wrong_workspace', `This bot is in ${this.app.teamName}, not in that workspace.`)
      }
      if (ref.containerId === CONNECTOR_USER_CONTAINER) {
        if (ref.messageId || !PERSON.test(ref.threadId ?? '')) {
          throw bad
        }
        return { user: ref.threadId! }
      }
      return this.checked({ channel: ref.containerId, thread: ref.threadId, ts: ref.messageId }, bad)
    }
    if (/^https?:\/\//i.test(raw)) {
      const url = URL.canParse(raw) ? new URL(raw) : null
      const [, channel, at] = /^\/(?:archives|client\/[A-Z0-9]+)\/([A-Z0-9]+)(?:\/(?:thread\/[A-Z0-9]+-)?([^/]+))?\/?$/.exec(url?.pathname ?? '') ?? []
      if (!channel || !/(^|\.)slack\.com$/.test(url!.hostname)) {
        throw bad
      }
      const [, whole, part] = /^p(\d+)(\d{6})$/.exec(at ?? '') ?? []
      if (!whole) {
        return this.checked({ channel, thread: at }, bad)
      }
      return this.checked({ channel, thread: url!.searchParams.get('thread_ts') ?? undefined, ts: `${whole}.${part}` }, bad)
    }
    // An id has a digit or is long, so a name in capitals isn't one.
    const id = /^(?:user:|<[@#])?((?=\D*\d|\w{9})[A-Z0-9]+)(?:\|[^>]*)?>?$/.exec(raw)?.[1] ?? ''
    if (PERSON.test(id)) {
      return { user: id }
    }
    if (CHANNEL.test(id)) {
      return { channel: id }
    }
    const name = raw.replace(/^[#@]/, '').trim()
    if (!name || /^\w+:/.test(raw)) {
      throw bad
    }
    return { name, of: raw.startsWith('#') ? 'channel' : raw.startsWith('@') ? 'person' : 'any' }
  }

  private checked(place: Place, bad: Refusal): Place {
    if (!CHANNEL.test(place.channel) || [place.thread, place.ts].some((ts) => ts !== undefined && !TS.test(ts))) {
      throw bad
    }
    return place
  }

  /** The one place an input names. A person stands for the direct messages the bot has with them. */
  private async place(input: string): Promise<Place> {
    let named = this.named(input)
    if ('name' in named) {
      const { name, of } = named
      const people = of === 'person'
      const { matches, complete } = people ? await this.people(name) : { matches: await this.channels(name), complete: true }
      const exact = matches.filter((match) => match.exact)
      // While some people are unread, there may be another of that name.
      if (exact.length > 1 || (exact.length && !complete)) {
        const found = exact.map(({ ref, label }) => `${ref} (${label})`).join(', ')
        throw new Refusal('ambiguous', `More than one may be called that. Name one by its ref: ${found}`.slice(0, 800))
      }
      if (!exact.length) {
        const where = people
          ? `people of the workspace${complete ? '' : ' read so far'}.`
          : `channels this bot works in. Someone in a channel can bring the bot there with /invite.${await this.unlisted()}`
        throw new Refusal('not_found', `Nothing is called ${name.slice(0, 80)} among the ${where} Look for it with \`orca slack find\`.`)
      }
      named = this.named(exact[0]!.ref)
    }
    if ('user' in named) {
      const { bot, app } = this
      const { user } = named
      if (!bot.slack.mayAsk(bot.id, user) || !(await bot.person(app, user)).member) {
        throw new Refusal('not_allowed', BARRED.asker_lost_access!)
      }
      const channel = bot.slack.directWith(bot.id, user)
      if (!channel) {
        throw new Refusal(
          'no_direct_messages',
          "The bot has no direct messages with them yet. Ask them to write to it once: this connector server doesn't start any, which takes the im:write permission the bot's Slack app doesn't have.",
          { scope: 'im:write' }
        )
      }
      return { channel }
    }
    return named as Place
  }

  private async unlisted(): Promise<string> {
    const { unlisted } = await this.bot.channels(this.app)
    return unlisted && ` Some channels are not listed: the bot's Slack app lacks ${unlisted}.`
  }

  /** A message to act on; a thread stands for its first one. */
  private async message(input: string): Promise<Place & { ts: string }> {
    const place = await this.place(input)
    const ts = place.ts ?? place.thread
    if (!ts) {
      throw new Refusal('not_a_message', 'Name a message, by its link or by the ref `orca slack read` or `post` prints.')
    }
    return { ...place, ts }
  }

  private async channels(name: string): Promise<ConnectorRefView[]> {
    const wanted = name.toLowerCase()
    const { channels } = await this.bot.channels(this.app)
    return best(
      channels
        .filter((info) => !info.is_im && typeof info.name === 'string' && info.name.toLowerCase().includes(wanted))
        .map((info) => ({
          ...this.view({ channel: String(info.id) }, `#${clean(info.name)}`),
          key: String(info.id),
          ...(info.name.toLowerCase() === wanted ? { exact: true as const } : {})
        }))
    )
  }

  private async people(name: string): Promise<{ matches: ConnectorRefView[]; complete: boolean }> {
    const wanted = name.toLowerCase()
    const { members, complete } = await this.bot.members()
    const matches = best(
      members
        .filter(({ names }) => names.some((each) => each.toLowerCase().includes(wanted)))
        .map(({ id, name: shown, names }) => ({
          ...this.personView(id, shown),
          key: id,
          ...(names.some((each) => each.toLowerCase() === wanted) ? { exact: true as const } : {})
        }))
    )
    return { matches, complete }
  }

  private async find(input: string): Promise<ConnectorActionResult> {
    const { workspace } = this.request.args
    const { teamId, teamName } = this.app
    const home = [this.home().ref, teamId, teamName].map((each) => each.toLowerCase())
    if (workspace && !home.includes(workspace.trim().toLowerCase())) {
      throw new Refusal('wrong_workspace', `This bot is only in ${teamName}.`)
    }
    const named = this.named(input)
    if ('user' in named) {
      const { name, member } = await this.bot.person(this.app, named.user)
      const match = { ...this.personView(named.user, name ?? named.user), key: named.user, exact: true as const }
      return { matches: member ? [match] : [] }
    }
    if ('channel' in named) {
      await this.admit(named.channel, 'hear')
      return { matches: [{ ...this.view(named, this.labelOf(named.channel)), key: named.channel, exact: true }] }
    }
    const { name, of } = named
    const channels = of === 'person' ? [] : await this.channels(name)
    const people = of === 'channel' ? { matches: [], complete: true } : await this.people(name)
    const matches = best([...channels, ...people.matches])
    const notes = [
      matches.length > MAX_MATCHES ? `${matches.length - MAX_MATCHES} more match; use a longer name.` : '',
      people.complete ? '' : 'The workspace is large and not all of its people were read yet; try again for more.',
      of === 'person' ? '' : 'Only channels this bot is in and may work in are listed.'
    ]
    return { matches: matches.slice(0, MAX_MATCHES), note: notes.filter(Boolean).join(' ') }
  }

  // --- What is allowed ---

  /** Refuses a place where people could not ask the bot either, by Slack's word of this moment. */
  private async admit(channel: string, to: 'hear' | 'speak'): Promise<void> {
    const { bot, request } = this
    const barred = await bot.barred(channel, to)
    if (barred) {
      throw new Refusal('not_allowed', BARRED[barred] ?? BARRED.channel_not_for_bots!)
    }
    if (to === 'hear' && channel.startsWith('D')) {
      // What someone wrote to the bot alone is for a run that answers them there, or that the owner started
      // and is about the owner's own.
      const { conversation, turnFor } = request
      const person = bot.slack.lastAsker(bot.id, channel)
      const here = conversation?.source === 'slack' && bot.slack.channelOf(bot.id, conversation.externalId) === channel
      const may = person && bot.slack.mayAsk(bot.id, person) && (here || (turnFor === 'owner' && person === bot.askers().owner))
      // Someone who left the workspace is still on the list, and their chat still there.
      if (!may || !(await bot.person(this.app, person, 0)).member) {
        throw new Refusal('not_allowed', "Those are someone's direct messages with the bot. Only a chat with that person there can read them.")
      }
    }
  }

  private labelOf(channel: string): string {
    const name = this.bot.nameOf(channel)
    return channel.startsWith('D') ? 'direct messages' : name ? `#${name}` : channel
  }

  // --- The verbs ---

  private async check({ channel }: Place): Promise<ConnectorActionResult> {
    const { bot, app } = this
    if (!hears(app, channel)) {
      throw new Refusal('not_allowed', BARRED.bot_is_off_here!)
    }
    if (channel.startsWith('D')) {
      const can = (to: 'hear' | 'speak') =>
        this.admit(channel, to).then(
          () => true,
          (error: unknown) => {
            if (error instanceof Refusal) {
              return false
            }
            throw error
          }
        )
      const access = { member: true, canRead: await can('hear'), canPost: await can('speak') }
      return { target: this.view({ channel }, this.labelOf(channel)), access }
    }
    const { channel: info = {} } = await bot.call('conversations.info', { channel })
    const trouble = channelTrouble(info)
    const member = info.is_member === true
    if (!member && this.request.args.join) {
      throw new Refusal(
        'missing_scope',
        "The bot can't join by itself: that takes the channels:join permission its Slack app doesn't have. Someone in the channel can bring it in with /invite.",
        { scope: 'channels:join' }
      )
    }
    const can = member && trouble === null
    const howToJoin = trouble
      ? `This connector server keeps bots out of it: it ${trouble}.`
      : member
        ? undefined
        : 'Someone in the channel can bring the bot in with /invite.'
    return {
      target: this.view({ channel }, info.name && (can || info.is_private === false) ? `#${clean(String(info.name))}` : channel),
      access: { member, canRead: can, canPost: can, ...(howToJoin ? { howToJoin } : {}) }
    }
  }

  private async read(place: Place): Promise<ConnectorActionResult> {
    const { limit = 20, before } = this.request.args
    const { channel, ts } = place
    const thread = place.thread === ts ? undefined : place.thread
    await this.admit(channel, 'hear')
    let until: string | undefined
    if (before) {
      const older = await this.message(before)
      if (older.channel !== channel) {
        throw new Refusal('not_found', '--before takes a ref from a read of the same place.')
      }
      until = older.ts
    }
    const notes: string[] = []
    let messages: SlackAnswer[]
    let more = false
    if (ts) {
      const at = { channel, oldest: ts, latest: ts, inclusive: true, limit: 2 }
      const answer = thread
        ? await this.bot.call('conversations.replies', { ...at, ts: thread })
        : await this.bot.call('conversations.history', at)
      messages = listed(answer).filter((message) => message.ts === ts)
      if (!messages.length) {
        throw new Refusal('message_not_found', 'Slack shows no such message there. One in a thread needs the ref or link that names its thread.')
      }
    } else if (thread) {
      // Slack gives a thread from its start.
      messages = []
      let cursor: string | undefined
      let page = 0
      do {
        const answer = await this.bot.call('conversations.replies', { channel, ts: thread, latest: until, limit: 1_000, cursor })
        messages.push(...listed(answer))
        cursor = answer.response_metadata?.next_cursor || undefined
      } while (cursor && ++page < MAX_THREAD_PAGES)
      if (cursor) {
        notes.push('The thread is too long to read whole: its latest messages are missing here.')
      }
      messages = messages.filter((message) => !until || message.ts < until)
      more = messages.length > limit
      messages = messages.slice(-limit)
    } else {
      const answer = await this.bot.call('conversations.history', { channel, latest: until, limit })
      messages = listed(answer).filter((message) => !until || message.ts < until)
      more = answer.has_more === true || Boolean(answer.response_metadata?.next_cursor)
      const threads = messages.filter(({ reply_count: replies }) => replies > 0)
      if (threads.length) {
        const refs = threads.map(({ ts, reply_count: replies }) => `${this.view({ channel, thread: ts }, '').ref} (${Number(replies)})`)
        notes.push(`Threads here, by number of replies: ${refs.join(', ')}`)
      }
    }
    messages.sort((one, other) => (one.ts < other.ts ? -1 : 1))
    const shown = await Promise.all(messages.map((message) => this.shown(channel, message, ts !== undefined)))
    return {
      target: this.view(place, this.labelOf(channel)),
      messages: shown,
      ...(more && shown[0] ? { before: shown[0].ref } : {}),
      ...(notes.length ? { note: notes.join('\n') } : {})
    }
  }

  private async shown(channel: string, message: SlackAnswer, whole: boolean) {
    const { ts, thread_ts: thread, user, bot_id: byBot } = message
    const app = Boolean(byBot || message.app_id)
    const named = !app && typeof user === 'string' ? await this.bot.person(this.app, user).catch(() => null) : null
    const author =
      named?.name ?? (clean(String(message.bot_profile?.name ?? message.username ?? '')).slice(0, 80) || (typeof user === 'string' ? user : 'an app'))
    const attached = (Array.isArray(message.attachments) ? message.attachments : []).map((each) => each?.fallback ?? each?.text)
    const words = [message.text, ...attached].filter((each) => typeof each === 'string' && each)
    const text = [plainText(words.join('\n')), ...filesOf(message.files)].filter(Boolean).join('\n')
    return {
      ...this.view({ channel, thread, ts }, `${author}: ${clean(text).slice(0, 80)}`),
      author,
      ...(app ? { app: true } : {}),
      text: whole || text.length <= MAX_READ_TEXT ? text : `${text.slice(0, MAX_READ_TEXT)}… [cut; read this message by its ref for the rest]`,
      at: Math.floor(Number(ts) * 1000)
    }
  }

  private post({ channel, thread, ts }: Place): Promise<ConnectorActionResult> {
    const { posting, id } = this.bot
    const { postId } = this.request.args
    const words = this.words()
    if (!postId) {
      throw new Refusal('invalid_request', 'A post needs a postId.')
    }
    const root = thread ?? ts
    // Orca may choose any postId, and this key goes to Slack and the log.
    const key = `post:${id}:${hash(postId)}`
    const request = hash(JSON.stringify([channel, root ?? null, words]))
    let now = posting.get(key)
    if (!now) {
      now = { request, result: this.publish(key, request, channel, root, words).finally(() => posting.delete(key)) }
      posting.set(key, now)
    }
    if (now.request !== request) {
      throw POST_ID_USED
    }
    return now.result
  }

  private async publish(key: string, request: string, channel: string, root: string | undefined, words: string) {
    const { bot } = this
    const before = bot.slack.post(key)
    if (before && before.request !== request) {
      throw POST_ID_USED
    }
    if (!before) {
      await this.admit(channel, 'speak')
      if (bot.slack.postedSince(bot.id, channel, bot.now() - LATELY_MS) >= MAX_POSTS_LATELY) {
        throw new Refusal('rate_limited', `The bot posted ${MAX_POSTS_LATELY} messages there in ten minutes. Nothing was posted. Try again later.`)
      }
    }
    const externalId = bot.slack.postsIn(bot.id, channel)
    const posted = await bot.postOnce(key, { externalId, channel, threadTs: root ?? null }, words, request).catch((error: unknown) => {
      if (error instanceof SlackError && BARRED[error.code]) {
        throw new Refusal('not_allowed', BARRED[error.code]!)
      }
      if (error instanceof SlackError && ['post_without_key', 'post_not_found'].includes(error.code)) {
        throw UNCERTAIN
      }
      throw error
    })
    if (!posted) {
      throw UNCERTAIN
    }
    return { target: this.view({ channel, thread: root, ts: posted }, this.labelOf(channel)) }
  }

  private words(): string {
    const text = this.request.args.text?.trim()
    if (!text) {
      throw new Refusal('invalid_request', 'There are no words to post.')
    }
    const words = withFewMentions(withoutBroadcasts(text))
    if (words.length > MAX_TEXT) {
      throw new Refusal('too_long', `Slack takes about ${MAX_TEXT} characters in one message, and this has ${words.length}. Nothing was changed. Post it in parts.`)
    }
    return words
  }

  /** The agent's own post at a message. Its answers in chats, cards and notices are the server's to change. */
  private async own({ channel, ts }: { channel: string; ts: string }) {
    await this.admit(channel, 'speak')
    const { bot } = this
    const own = bot.slack.ownPost(bot.id, channel, ts)
    if (!own.length) {
      throw new Refusal('not_own_post', 'Only messages this bot posted with `orca slack post` in the last 90 days can be changed or deleted. Nothing was changed.')
    }
    return own
  }

  private async edit(message: Place & { ts: string }): Promise<ConnectorActionResult> {
    const words = this.words()
    const { channel, ts } = message
    const [first, ...rest] = await this.own(message)
    // No blocks, so no buttons, whatever the words are.
    await this.bot.call('chat.update', { channel, ts: first!.ts, markdown_text: words })
    await this.remove(channel, rest)
    return { target: this.view(message, this.labelOf(channel)) }
  }

  private async delete(message: Place & { ts: string }): Promise<ConnectorActionResult> {
    const { channel } = message
    await this.remove(channel, await this.own(message))
    return { target: this.view(message, this.labelOf(channel)) }
  }

  private async remove(channel: string, posts: { key: string; ts: string }[]): Promise<void> {
    for (const { key, ts } of posts) {
      await this.bot.call('chat.delete', { channel, ts }).catch((error: unknown) => {
        if (!(error instanceof SlackError && error.code === 'message_not_found')) {
          throw error
        }
      })
      // The row stays, so a repeat of the post doesn't bring the message back.
      this.bot.slack.postGivenUp(key)
    }
  }

  private async react(message: Place & { ts: string }, emoji: string): Promise<ConnectorActionResult> {
    const { channel, ts } = message
    const { remove } = this.request.args
    const plain = emoji.trim().replace(/\uFE0F/g, '')
    const name = EMOJI[plain] ?? plain.replace(/^:|:$/g, '')
    if (!/^[\p{Ll}\p{Lo}\p{M}\d_+'-]+(::skin-tone-[2-6])?$/u.test(name)) {
      throw new Refusal('unknown_emoji', 'Name the emoji by its Slack shortcode, such as :tada:.')
    }
    await this.admit(channel, 'speak')
    await this.bot.call(remove ? 'reactions.remove' : 'reactions.add', { channel, timestamp: ts, name }).catch((error: unknown) => {
      // It is as asked already.
      if (!(error instanceof SlackError && error.code === (remove ? 'no_reaction' : 'already_reacted'))) {
        throw error
      }
    })
    return { target: this.view(message, `:${name}: ${remove ? 'removed' : 'added'}`) }
  }
}

const hash = (text: string): string => createHash('sha256').update(text).digest('hex')

const POST_ID_USED = new Refusal(
  'post_id_used',
  'That postId belongs to another post, to another place or with other words. Nothing was posted.'
)
const UNCERTAIN = new Refusal(
  'post_uncertain',
  "Slack didn't say whether that was posted, so it wasn't posted again. Read the place before you post it once more."
)

const listed = (answer: SlackAnswer): SlackAnswer[] =>
  (Array.isArray(answer.messages) ? answer.messages : []).filter(({ ts }) => TS.test(ts))

/** Whole names first, then by name. */
const best = (matches: ConnectorRefView[]): ConnectorRefView[] =>
  matches.sort((one, other) => Number(other.exact ?? false) - Number(one.exact ?? false) || one.label.localeCompare(other.label))
