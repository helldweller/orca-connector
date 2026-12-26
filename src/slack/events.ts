import { z } from 'zod'
import { BARE_MENTION_TEXT } from '../contract/delivery-messages.js'
import type { InboxMessage, Press } from '../store/slack-store.js'
import type { SlackApp } from '../store/store.js'
import type { SlackAnswer } from './api.js'
import { ANSWER_ACTION, STOP_ACTION } from './cards.js'

const Id = z.string().regex(/^[A-Z][A-Z0-9]{1,31}$/)
const Ts = z.string().regex(/^\d{1,16}\.\d{1,9}$/)
const Payload = z.object({
  type: z.literal('event_callback'),
  api_app_id: z.string(),
  team_id: z.string().optional(),
  is_ext_shared_channel: z.boolean().nullish(),
  authorizations: z.array(z.object({ team_id: z.string().nullish() })).optional(),
  event: z.object({
    type: z.enum(['app_mention', 'message']),
    channel: Id,
    user: Id,
    ts: Ts,
    thread_ts: Ts.optional(),
    text: z.string().default(''),
    channel_type: z.string().optional(),
    subtype: z.string().optional(),
    bot_id: z.unknown().optional(),
    app_id: z.unknown().optional(),
    edited: z.unknown().optional(),
    hidden: z.unknown().optional(),
    team: z.string().nullish(),
    user_team: z.string().nullish(),
    source_team: z.string().nullish(),
    files: z.array(z.object({ name: z.string().nullish() })).optional().catch(undefined)
  })
})

/** Whether a bot listens and speaks in a channel; direct messages count as one, `dm`. */
export const hears = ({ channels }: SlackApp, channel: string): boolean =>
  !channels.length || channels.includes(channel.startsWith('D') ? 'dm' : channel)

/** Slack writes these three characters of what people type as entities, and no others. */
export const plainText = (text: string): string =>
  text.replace(/&(lt|gt|amp);/g, (_, name: string) => ({ lt: '<', gt: '>' })[name] ?? '&')

/** A message's files by name, which is all the bot gets of them. */
export const filesOf = (files: { name?: string | null | undefined }[] | undefined): string[] =>
  (files ?? []).slice(0, 10).map(({ name }) => `[file: ${(name ?? 'unnamed').replace(/[\r\n\]]+/g, ' ').slice(0, 200)}]`)

// A message with no subtype is a person's own words; so are these. Every other one is Slack's notice of
// something else: an edit, a deletion, a join, a bot's post.
const SPOKEN = new Set(['file_share', 'thread_broadcast'])

/**
 * Reads an event as a message for the bot, or null for anything else. `text` is null when its author may
 * not ask: their words are dropped here and never kept.
 */
export function readSlackEvent(
  payload: unknown,
  app: SlackApp,
  asks: {
    mayAsk: (userId: string) => boolean
    takesPart: (channel: string, thread: string, ts: string) => boolean
  }
): Omit<InboxMessage, 'receivedAt'> | null {
  const read = Payload.safeParse(payload)
  if (!read.success || read.data.api_app_id !== app.appId) {
    return null
  }
  const { event, team_id: outerTeam, authorizations, is_ext_shared_channel: shared } = read.data
  // The app may be installed in another workspace too; this bot's token is for one.
  if (authorizations?.length && !authorizations.some((each) => each.team_id === app.teamId)) {
    return null
  }
  const { channel, user, ts, subtype, channel_type: type } = event
  if (
    (subtype !== undefined && !SPOKEN.has(subtype)) ||
    // Another company would read the answer.
    shared ||
    event.bot_id ||
    // An app can post in a person's name; those aren't the person's words.
    event.app_id ||
    event.edited ||
    event.hidden ||
    user === app.botUserId ||
    type === 'mpim'
  ) {
    return null
  }
  const direct = channel.startsWith('D')
  if (!hears(app, channel)) {
    return null
  }
  const mention = new RegExp(`[ \\t]?<@${app.botUserId}(?:\\|[^>]*)?>[ \\t]?`, 'g')
  const mentioned = event.text.search(mention) !== -1
  const threadTs = event.thread_ts && event.thread_ts !== ts ? event.thread_ts : null
  if (!direct && !mentioned && !(threadTs && asks.takesPart(channel, threadTs, ts))) {
    return null
  }
  // In a channel shared with another company, people of both write: only this workspace's may ask.
  const teams = [event.user_team, event.source_team, event.team].filter(Boolean)
  const ours = (teams.length ? teams : [outerTeam]).every((team) => team === app.teamId)
  const base = {
    channel,
    ts,
    threadTs,
    userId: user,
    mentioned,
    kind: direct
      ? ('direct_message' as const)
      : type === 'group'
        ? ('private_channel' as const)
        : type === 'channel'
          ? ('public_channel' as const)
          : ('channel' as const)
  }
  if (!ours || !asks.mayAsk(user)) {
    // Someone who called on the bot is told; anyone else in its thread is just talking.
    return direct || mentioned ? { ...base, text: null } : null
  }
  const words = [plainText(event.text.replace(mention, ' ')).trim(), ...filesOf(event.files)].filter(Boolean).join('\n')
  if (!words && !mentioned) {
    return null
  }
  return { ...base, text: words || BARE_MENTION_TEXT }
}

/** When an event was written, by Slack's clock, whatever it says; null for anything else. */
export function timeOf(payload: SlackAnswer, app: SlackApp): string | null {
  const { type, ts } = payload.event ?? {}
  const ours = payload.api_app_id === app.appId && (type === 'message' || type === 'app_mention')
  return ours && Ts.safeParse(ts).success ? ts : null
}

/** Puts a message of Slack's history as the event it was. It is read as it stands now, so that it was
 *  edited doesn't count. */
export const asEvent = (message: SlackAnswer, app: SlackApp, channel: string): SlackAnswer => ({
  type: 'event_callback',
  api_app_id: app.appId,
  team_id: app.teamId,
  event: { ...message, type: 'message', channel, edited: undefined }
})

const Pressed = z.object({
  type: z.literal('block_actions'),
  api_app_id: z.string(),
  team: z.object({ id: z.string() }),
  user: z.object({ id: Id, team_id: z.string().nullish() }),
  container: z.object({
    type: z.literal('message'),
    channel_id: Id,
    message_ts: Ts,
    thread_ts: Ts.nullish(),
    is_ephemeral: z.literal(false).nullish()
  }),
  actions: z.tuple([z.object({ action_id: z.string(), action_ts: Ts, value: z.string().max(200) })])
})

/** Reads a press of one of the bot's buttons, or null for anything else. Who pressed is what Slack says;
 *  the button only says which option, of which question. */
export function readSlackPress(payload: unknown, app: SlackApp): Press | null {
  const read = Pressed.safeParse(payload)
  if (!read.success) {
    return null
  }
  const { api_app_id: appId, team, user, container, actions } = read.data
  // Someone of another company can press what they can see.
  if (appId !== app.appId || team.id !== app.teamId || (user.team_id ?? app.teamId) !== app.teamId) {
    return null
  }
  const [{ action_id: id, action_ts: actionTs, value }] = actions
  const action = id === STOP_ACTION ? 'stop' : id.startsWith(`${ANSWER_ACTION}:`) ? 'answer' : null
  return action
    ? {
        channel: container.channel_id,
        messageTs: container.message_ts,
        actionTs,
        userId: user.id,
        threadTs: container.thread_ts ?? null,
        action,
        value
      }
    : null
}
