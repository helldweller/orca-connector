// The words a bot posts, made safe to post and cut to what Slack takes.

// Slack takes 12,000 characters of Markdown in one message.
const MAX_POST_CHARS = 11_000
const ZERO_WIDTH_SPACE = '\u200b'

// The ways to write `<!` and `@` that Markdown would turn back into them.
const BROADCAST_TAG = /(<|&lt;|&#0*60;|&#x0*3c;)(?=\\*!|&excl;|&#0*33;|&#x0*21;)/gi
const BROADCAST_NAME = /(@|&commat;|&#0*64;|&#x0*40;)(?=(?:channel|here|everyone)\b)/gi

const MAX_MENTIONS = 5
const MENTION = /(<|&lt;|&#0*60;|&#x0*3c;)(?=\\*@|&commat;|&#0*64;|&#x0*40;)/gi

/** Lets one answer call on a few people; the rest are only named by their ids. */
export function withFewMentions(text: string): string {
  let left = MAX_MENTIONS
  return text.replace(MENTION, (start) => (left-- > 0 ? start : `${start}${ZERO_WIDTH_SPACE}`))
}

/** Keeps a bot's words from calling a whole channel or a user group: `<!channel>`, `<!subteam^S1>`,
 *  `@here`. They read the same, with an invisible space inside. */
export function withoutBroadcasts(text: string): string {
  return text
    .replace(BROADCAST_TAG, `$1${ZERO_WIDTH_SPACE}`)
    .replace(BROADCAST_NAME, `$1${ZERO_WIDTH_SPACE}`)
}

// A bot told to stay silent ends with this marker, usually alone.
const QUIET_END = /(?:^|\n)[ \t]*[`*_]*NO_REPLY[`*_.!]*\s*$/

/** What a reply says in its thread; null for one that says nothing. */
export function replyText(reply: {
  outcome: string
  text: string | null
  detail: string | null
}): string | null {
  const { outcome, text, detail } = reply
  switch (outcome) {
    case 'answered':
      return text?.replace(QUIET_END, '').trim() || null
    // Chosen silence; answered together with another message; told by the turn a stop ended.
    case 'quiet':
    case 'unattributed':
    case 'stop_covered':
      return null
    case 'interrupted':
      return '_The agent stopped before it answered. Send your message again to retry._'
    case 'failed':
      return `_${failure(detail)}_`
    case 'cancelled':
    case 'withdrawn':
      return '_Stopped._'
    case 'no_answer':
      return detail === 'tools_ran'
        ? '_The agent finished without writing an answer. Some of its actions may have run, so check before you ask again._'
        : '_The agent finished without writing an answer. Ask again if you still need one._'
    case 'cleared':
    case 'not_found':
      return '_The chat was cleared in Orca before this was answered. Ask again._'
    case 'undelivered':
      return `_${undelivered(detail)}_`
    default:
      return '_This request ended without an answer._'
  }
}

function failure(category: string | null): string {
  switch (category) {
    case 'usage_limit':
      return 'The agent has reached its usage limit. Try again later.'
    case 'signed_out':
      return "The agent isn't signed in on its computer."
    case 'model_unavailable':
      return 'The model for this conversation is unavailable. Choose a different model in Orca, then send your message again.'
    case 'not_set_up':
    case 'folder_missing':
      return "The agent can't run on its computer. Check its setup in Orca."
    case 'unconfirmed':
      return "Orca lost track of this request. It may have finished, so check before you ask again."
    default:
      return 'The agent ran into an error before it answered. Send your message again to retry.'
  }
}

function undelivered(reason: string | null): string {
  switch (reason) {
    case 'expired':
      return "The bot's computer didn't come online in time, so it never got this. Send it again."
    case 'bot_paused':
      return 'This bot is paused in Orca.'
    case 'unknown':
      return "It isn't clear whether the bot got this. Check in Orca before you send it again."
    default:
      return "Orca couldn't take this message. Check the bot in Orca, then send it again."
  }
}

/** Cuts Markdown into posts, at a paragraph or line where it can. A code block that is cut is closed and
 *  opened again. */
export function splitPosts(text: string, max = MAX_POST_CHARS): string[] {
  const posts: string[] = []
  let rest = text
  let fence = ''
  while (rest) {
    const start = fence && `${fence}\n`
    if (start.length + rest.length <= max) {
      posts.push(start + rest)
      break
    }
    // Room for a closing fence.
    const room = max - start.length - 16
    const cut = cutBefore(rest, room)
    let post = start + rest.slice(0, cut)
    fence = openFence(post)
    if (fence) {
      post += `\n${/^[`~]+/.exec(fence.trim())![0]}`
    }
    posts.push(post)
    rest = rest.slice(cut).replace(/^\n+/, '')
  }
  return posts
}

function cutBefore(text: string, room: number): number {
  for (const mark of ['\n\n', '\n', ' ']) {
    const at = text.lastIndexOf(mark, room)
    if (at > room / 2) {
      return at
    }
  }
  // Never between the halves of one character.
  return /[\uD800-\uDBFF]/.test(text[room - 1]!) ? room - 1 : room
}

/** The line that opened the code block a text ends inside, or ''. A longer one than a post has room for
 *  is cut to its marks. */
function openFence(text: string): string {
  let open = ''
  for (const line of text.split('\n')) {
    const [, marks, info] = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line) ?? []
    if (!marks) {
      continue
    }
    const opened = /^[`~]+/.exec(open.trim())?.[0]
    if (!opened) {
      open = marks[0] === '`' && info!.includes('`') ? '' : line.length > 40 ? marks.slice(0, 10) : line
    } else if (marks[0] === opened[0] && marks.length >= opened.length && !info!.trim()) {
      open = ''
    }
  }
  return open
}
