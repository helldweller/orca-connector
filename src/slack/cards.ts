// The two messages with buttons: a question the agent asked, and "Working on it". What the agent wrote is
// shown as text only, so it can't be mistaken for the rest of the message, link anywhere or call anyone.
import { createHash } from 'node:crypto'
import type { ConnectorPendingPrompt } from '../contract/event-messages.js'

export type Card = { text: string; blocks: object[] }

/** How a question stands. */
export type PromptState =
  /** `retry`: a press before didn't get through. */
  | { at: 'open'; retry: boolean }
  | { at: 'sending' | 'answered'; choice: string; by: string }
  | { at: 'elsewhere'; choice: string | null }
  | { at: 'closed' }
  /** The bot may not speak here any more. */
  | { at: 'off' }

export const ANSWER_ACTION = 'orca_answer'
export const STOP_ACTION = 'orca_stop'

// Slack's own bounds, and one for what an owner can be expected to read in a thread.
const MAX_BUTTONS = 25
const MAX_LABEL = 75
const MAX_WORDS = 2_500

const say = (text: string, style?: object) => ({ type: 'text', text, ...(style ? { style } : {}) })
const line = (...elements: object[]) => ({ type: 'rich_text_section', elements })
const words = (...elements: object[]) => ({ type: 'rich_text', elements })
const BOLD = { bold: true }

/** What a button was shown for: another question, or the same one changed, has another mark. */
export const markOf = (promptBody: string): string =>
  createHash('sha256').update(promptBody).digest('hex').slice(0, 16)

/** Makes visible what would hide part of a command: characters without a shape, and long gaps. */
export function plainly(text: string): string {
  return text
    .replace(/[\p{Cf}\p{Co}\p{Cs}\u2028\u2029]|(?![\n\t])\p{Cc}/gu, (each) => `⟨U+${each.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}⟩`)
    .replace(/[^\S\n]{16,}/g, (gap) => ` ⟨${gap.length} spaces⟩ `)
    .replace(/\n{4,}/g, (gap) => `\n⟨${gap.length - 1} empty lines⟩\n`)
}

/** Why a question can only be answered in Orca, or null. */
function onlyInOrca(prompt: ConnectorPendingPrompt): string | null {
  if (prompt.kind === 'unsupported' || !prompt.options.length || prompt.options.length > MAX_BUTTONS) {
    return 'It can only be answered in Orca.'
  }
  // Orca cuts a long command and marks the cut with "…". Nobody should allow what they can't see.
  if (prompt.kind === 'approval' && /…\s*(?:\n|$)/.test(`${prompt.tool}\n${prompt.summary ?? ''}`)) {
    return 'It is too long to show here in full. Read and answer it in Orca.'
  }
  const shown = prompt.kind === 'approval' ? `${prompt.tool}${prompt.summary ?? ''}` : prompt.question
  return plainly(shown).length > MAX_WORDS ? 'It is too long to show here. Read and answer it in Orca.' : null
}

/** The options a prompt can be answered with from Slack. */
export const buttonsOf = (prompt: ConnectorPendingPrompt) =>
  prompt.kind === 'unsupported' || onlyInOrca(prompt) ? [] : prompt.options

function question(prompt: ConnectorPendingPrompt): object[] {
  if (prompt.kind === 'approval') {
    const summary = prompt.summary?.replace(/^(`{3,})\n([\s\S]*)\n\1$/, '$2')
    return [
      line(say('The agent asks for permission: '), say(plainly(prompt.tool), BOLD)),
      summary
        ? { type: 'rich_text_preformatted', elements: [say(plainly(summary))] }
        : line(say('Orca gave no more details.'))
    ]
  }
  if (prompt.kind === 'unsupported' || !prompt.question.trim()) {
    return [line(say('The agent has a question.'))]
  }
  const long = prompt.options.some(({ label, description }) => description || label.length > MAX_LABEL)
  return [
    line(say('The agent asks: ', BOLD), say(plainly(prompt.question))),
    ...(long
      ? prompt.options.map(({ label, description }, index) =>
          line(say(`${index + 1}. ${plainly(label)}`.slice(0, 500)), say(description ? `: ${plainly(description)}`.slice(0, 500) : ' '))
        )
      : [])
  ]
}

export function promptCard(prompt: ConnectorPendingPrompt, mark: string, state: PromptState): Card {
  if (state.at === 'off') {
    return card('The agent has a question.', [words(line(say('The agent has a question. Answer it in Orca.')))])
  }
  const buttons = buttonsOf(prompt)
  const elsewhere = onlyInOrca(prompt)
  // One that isn't shown whole is only named.
  const asked = !elsewhere
    ? question(prompt)
    : prompt.kind === 'approval'
      ? question({ ...prompt, tool: prompt.tool.slice(0, 200) }).slice(0, 1)
      : [line(say('The agent has a question.'))]
  switch (state.at) {
    case 'open':
      return card('The agent has a question.', [
        words(...asked),
        ...(elsewhere
          ? [words(line(say(elsewhere)))]
          : [
              ...(state.retry
                ? [words(line(say("The last answer didn't get through. Choose again, or answer in Orca.")))]
                : []),
              {
                type: 'actions',
                elements: buttons.map(({ label }, index) => ({
                  type: 'button',
                  action_id: `${ANSWER_ACTION}:${index}`,
                  text: { type: 'plain_text', emoji: false, text: short(plainly(label), `Option ${index + 1}`) },
                  value: `${index}:${mark}`
                }))
              },
              hint("Only the bot's owner can answer. A message here is not an answer: it waits for one.")
            ])
      ])
    case 'sending':
      return card('Answering the agent…', [words(...asked, result(state, ' Passing it on…'))])
    case 'answered':
      return card('Answered.', [words(...asked, result(state, ''))])
    case 'elsewhere': {
      const choice = state.choice ? [say(': '), say(plainly(state.choice), BOLD)] : [say('.')]
      return card('Answered in Orca.', [words(...asked, line(say('Answered in Orca'), ...choice))])
    }
    case 'closed':
      return card('This question is closed.', [words(...asked, line(say('Closed without an answer from here.')))])
  }
}

export const WORKING: Card = card('Working on it…', [
  words(line(say('Working on it…', { italic: true }))),
  {
    type: 'actions',
    elements: [
      {
        type: 'button',
        action_id: STOP_ACTION,
        text: { type: 'plain_text', emoji: false, text: 'Stop' },
        value: STOP_ACTION
      }
    ]
  }
])
export const STOPPING: Card = card('Stopping…', [words(line(say('Stopping…', { italic: true })))])

function card(text: string, blocks: object[]): Card {
  return { text, blocks }
}

const result = ({ choice, by }: { choice: string; by: string }, more: string) =>
  line(say(plainly(choice), BOLD), say(', chosen by '), { type: 'user', user_id: by }, say(`.${more}`))

const hint = (text: string) => ({ type: 'context', elements: [{ type: 'plain_text', emoji: false, text }] })

const short = (text: string, empty: string): string =>
  (text.length > MAX_LABEL ? `${text.slice(0, MAX_LABEL - 1)}…` : text).trim() || empty
