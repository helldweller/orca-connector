// The two messages with buttons: a question the agent asked, and "Working on it". What the agent wrote is
// shown as text only, so it can't be mistaken for the rest of the message, link anywhere or call anyone.
import { createHash } from 'node:crypto'
import type { Prompt } from '../host/events.js'

export type Card = { text: string; blocks: object[] }

/** How a question stands. `unsure`: an answer was given from here, and nobody knows whether it arrived. */
export type PromptState =
  /** `last`: how a press before went. `away`: the owner isn't there to press anything. `stop`: the thread has
   *  a Stop button now. */
  | { at: 'open'; last: 'none' | 'failed' | 'unsure'; away: boolean; stop: boolean }
  | { at: 'sending' | 'answered'; choice: string; by: string; unsure?: boolean }
  | { at: 'elsewhere'; choice: string }
  /** `lost`: Orca forgot it, but the agent may still wait. */
  | { at: 'closed'; unsure: boolean; lost: boolean }
  /** The question's words may not be shown here, or not any more. */
  | { at: 'off'; open: boolean }

export const ANSWER_ACTION = 'orca_answer'
export const STOP_ACTION = 'orca_stop'

// Slack's own bounds, and some for what an owner can be expected to read in a thread. Of a button's label
// Slack may show no more than some 30 characters.
const MAX_BUTTONS = 25
const MAX_LABEL = 75
const MAX_SEEN_LABEL = 30
const MAX_CHOICE = 500
const MAX_WORDS = 2_500
const TOO_LONG = 'It is too long to show here. Read and answer it in Orca.'

const say = (text: string, style?: object) => ({ type: 'text', text, ...(style ? { style } : {}) })
const line = (...elements: object[]) => ({ type: 'rich_text_section', elements })
const words = (...elements: object[]) => ({ type: 'rich_text', elements })
const BOLD = { bold: true }

/** Tells one card from another. */
export const looksOf = (card: Card): string =>
  createHash('sha256').update(JSON.stringify(card)).digest('hex').slice(0, 16)

const written = (each: string): string =>
  `⟨U+${each.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}⟩`

/** Makes visible what would hide part of a command: characters without a shape, and long gaps. */
export function plainly(text: string): string {
  return text
    .replace(/[\p{Cf}\p{Co}\p{Cs}\p{Default_Ignorable_Code_Point}\u2800\u2028\u2029]|(?![\n\t])\p{Cc}/gu, written)
    .replace(/\n(?:[^\S\n]*\n){3,}/g, (gap) => `\n⟨${gap.split('\n').length - 2} empty lines⟩\n`)
    .replace(/[^\S\n]{16,}/g, (gap) => ` ⟨${gap.length} spaces⟩ `)
}

/** Whether Orca takes a person's next message for the answer: the agent asked and went on. A question the
 *  agent waits for holds messages back until it is closed. */
export const takesWords = (prompt: Prompt): boolean =>
  prompt.kind === 'question' && !!prompt.outlivesTurn && !!prompt.byReply

/** A folder's name, on one line whatever is in it. */
const folder = (cwd: string): string => plainly(cwd.replace(/[\n\t]/g, written))

/** The options that may be chosen from Slack. What a lasting permission covers isn't shown here, so only
 *  those that hold once; Orca has to say which they are, since a label can say anything. */
const offered = (prompt: Prompt) =>
  prompt.kind === 'unsupported'
    ? []
    : prompt.kind === 'question'
      ? prompt.options
      : prompt.options.filter(({ intent }) => intent === 'allow_once' || intent === 'reject_once')

const choiceOf = ({ label, description }: { label: string; description?: string | undefined }): string =>
  plainly(description ? `${label}: ${description}` : label)
const seen = (text: string): string => text.normalize('NFKC').replace(/\s+/g, ' ').replace(/:? $/, '').trim()

/** Why a question can only be answered in Orca, or null: nobody should answer what they can't see whole. */
function onlyInOrca(prompt: Prompt): string | null {
  const options = offered(prompt)
  if (prompt.kind === 'unsupported' || !options.length || options.length > MAX_BUTTONS) {
    return 'It can only be answered in Orca.'
  }
  if (prompt.kind === 'approval' && !(prompt.command?.trim() && (prompt.cwd ?? '.').trim())) {
    return "What it would run can't be shown here in full. Read and answer it in Orca."
  }
  if (prompt.kind === 'approval' && ownWords(prompt).length > MAX_WORDS) {
    return TOO_LONG
  }
  const choices = options.map(choiceOf)
  if (options.some(({ label }) => !seen(label)) || new Set(choices.map(seen)).size < choices.length) {
    return "Its choices can't be told apart here. Read and answer it in Orca."
  }
  const asked =
    prompt.kind === 'approval'
      ? plainly(prompt.command ?? '') + folder(prompt.cwd ?? '')
      : plainly(prompt.question)
  return choices.some((each) => each.length > MAX_CHOICE) || (asked + choices.join('')).length > MAX_WORDS
    ? TOO_LONG
    : null
}

/** What a button carries for an option. Orca's own id gives the answer, and anyone who reads the channel through
 *  Slack's API sees this, so it only lets the id be recognized. */
export const buttonValue = (optionId: string): string => createHash('sha256').update(optionId).digest('hex')

/** The options a prompt can be answered with from Slack. */
export const buttonsOf = (prompt: Prompt) => (onlyInOrca(prompt) ? [] : offered(prompt))

/** Whether the choices are written out and numbered, being more than a button shows. */
const isListed = (prompt: Prompt, away = false): boolean =>
  away || offered(prompt).some(({ label, description }) => description || plainly(label).length > MAX_SEEN_LABEL)

/** What Orca adds below a command, its other arguments as JSON; of a description alone, only the words.
 *  Null when it is anything else. */
function besides(below: string): string | null {
  try {
    const { description } = JSON.parse(/^\n(\{.*\})$/.exec(below)![1]!)
    const alone = typeof description === 'string' && below === `\n${JSON.stringify({ description })}`
    return alone ? description : below.trim()
  } catch {
    return null
  }
}

/** What the agent says of a permission. It writes the summary, and Orca adds the command to it: that is told
 *  once, and by us. */
function ownWords({ command = '', summary = '' }: Extract<Prompt, { kind: 'approval' }>): string {
  const own = `\n\n${summary.replace(/(?:^|\n\n)(`{3,})\n([\s\S]*)\n\1$/, '\n\n$2')}`
  const told = `\n\n${command.trim()}`
  const at = own.lastIndexOf(told)
  const below = at < 0 ? null : own.slice(at + told.length)
  const more = below && besides(below)
  return plainly((more === null ? summary : `${own.slice(0, at)}\n\n${more}`).trim())
}

const permission = (tool: string) => [
  say('The agent asks for permission: '),
  say(plainly(tool).replace(/\s+/g, ' ').slice(0, 200), BOLD)
]

function question(prompt: Prompt, away: boolean): object[] {
  const choices = isListed(prompt, away)
    ? offered(prompt).map((option, index) => line(say(`${index + 1}. ${choiceOf(option)}`)))
    : []
  if (prompt.kind !== 'approval') {
    const asked = prompt.kind === 'question' && prompt.question.trim()
    return asked
      ? [line(say('The agent asks: ', BOLD), say(plainly(prompt.question))), ...choices]
      : [line(say('The agent has a question.')), ...choices]
  }
  const words = ownWords(prompt)
  return [
    line(...permission(prompt.tool)),
    line(say('It would run:')),
    { type: 'rich_text_preformatted', elements: [say(plainly(prompt.command ?? ''))] },
    ...(prompt.cwd === undefined ? [] : [line(say('In the folder: '), say(folder(prompt.cwd), { code: true }))]),
    ...(words
      ? [line(say("The agent's own words:")), { type: 'rich_text_quote', elements: [say(words)] }]
      : []),
    ...choices
  ]
}

export function promptCard(prompt: Prompt, state: PromptState): Card {
  if (state.at === 'off') {
    return state.open
      ? card('The agent has a question.', [words(line(say('The agent has a question. Answer it in Orca.')))])
      : card('This question is closed.', [words(line(say('The agent had a question. It is closed.')))])
  }
  const elsewhere = onlyInOrca(prompt)
  // One that isn't shown whole is only named.
  const asked = !elsewhere
    ? question(prompt, state.at === 'open' && state.away)
    : prompt.kind === 'approval'
      ? [line(...permission(prompt.tool))]
      : [line(say('The agent has a question.'))]
  switch (state.at) {
    case 'open': {
      const last = {
        none: [],
        failed: ["The last answer didn't get through. Choose again, or answer in Orca."],
        unsure: ["It isn't clear whether the last answer got through. Check in Orca before you choose again."]
      }[state.last]
      const listed = isListed(prompt)
      const byWords = state.away
        ? 'Your next message here answers it.'
        : 'The next message to the bot here answers it too.'
      // Some agents offer no "no": there is only the end of the turn.
      const refusal =
        prompt.kind === 'approval' && !offered(prompt).some((option) => 'intent' in option && option.intent === 'reject_once')
          ? ` To refuse, ${state.stop ? 'press Stop or ' : ''}answer in Orca.`
          : ''
      return card('The agent has a question.', [
        words(...asked),
        ...[...last, ...(elsewhere ? [elsewhere] : [])].map((each) => words(line(say(each)))),
        ...(elsewhere || state.away
          ? takesWords(prompt)
            ? [hint(byWords)]
            : []
          : [
              {
                type: 'actions',
                elements: offered(prompt).map(({ id, label }, index) =>
                  button(`${ANSWER_ACTION}:${index}`, `${listed ? `${index + 1}. ` : ''}${plainly(label)}`, buttonValue(id))
                )
              },
              hint(
                takesWords(prompt)
                  ? `Only the bot's owner can press a button. ${byWords}`
                  : `Only the bot's owner can answer. A message here is not an answer: it waits for one.${refusal}`
              )
            ])
      ])
    }
    case 'sending':
      return card('Answering the agent…', [
        words(...asked, result(state, state.unsure ? " It isn't clear whether that got through. Check in Orca." : ' Passing it on…'))
      ])
    case 'answered':
      return card('Answered.', [words(...asked, result(state, ''))])
    case 'elsewhere':
      return card('Answered in Orca.', [
        words(...asked, line(say('Answered in Orca: '), say(plainly(state.choice), BOLD)))
      ])
    case 'closed': {
      const answer = state.unsure ? "It isn't clear whether the answer given here got through. " : ''
      const how = state.lost
        ? `${answer}The agent may still wait for an answer. Check in Orca.`
        : `This question is closed.${answer && ` ${answer}Check in Orca.`}`
      return card(state.lost ? 'Check in Orca.' : 'This question is closed.', [words(...asked, line(say(how)))])
    }
  }
}

/** The message of a thread at work. `turn`: the one its button stops; without one there is no button. */
export function statusCard(says: 'working' | 'stopping', turn: string | null): Card {
  const text = says === 'working' ? 'Working on it…' : 'Stopping…'
  return card(text, [
    words(line(say(text, { italic: true }))),
    ...(says === 'working' && turn !== null
      ? [{ type: 'actions', elements: [button(STOP_ACTION, 'Stop', turn)] }]
      : [])
  ])
}

const button = (action_id: string, label: string, value: string) => ({
  type: 'button',
  action_id,
  text: {
    type: 'plain_text',
    emoji: false,
    text: label.length > MAX_LABEL ? `${label.slice(0, MAX_LABEL - 1)}…` : label
  },
  value
})

function card(text: string, blocks: object[]): Card {
  return { text, blocks }
}

const result = ({ choice, by }: { choice: string; by: string }, more: string) =>
  line(say(plainly(choice), BOLD), say(', chosen by '), { type: 'user', user_id: by }, say(`.${more}`))

const hint = (text: string) => ({ type: 'context', elements: [{ type: 'plain_text', emoji: false, text }] })
