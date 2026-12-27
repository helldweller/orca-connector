// The Slack app made for a bot that is connected from Orca: slack-manifest.yaml, under the bot's name.
import { readFileSync } from 'node:fs'

type Group = { [key: string]: Group | Scalar | Scalar[] | undefined }
type Scalar = string | number | boolean

const FILE = new URL('../../../slack-manifest.yaml', import.meta.url)
// Slack's longest names of an app and of its bot user.
const MAX_APP_NAME = 35
const MAX_BOT_NAME = 80
const MAX_SLACK_USERNAME = 21

const CYRILLIC: Readonly<Record<string, string>> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'yo', ж: 'zh', з: 'z', и: 'i', й: 'y',
  к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f',
  х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
  ґ: 'g', є: 'ye', і: 'i', ї: 'yi', ў: 'u', ђ: 'dj', ј: 'j', љ: 'lj', њ: 'nj', ћ: 'c', џ: 'dzh',
  ѓ: 'gj', ѕ: 'dz', ќ: 'kj'
}

export type Manifest = {
  /** The permissions to ask for when the app is installed. */
  scopes: string[]
  /** What Slack is given, as JSON. */
  of: (botName: string, redirectUri: string, displayName?: string) => string
}

export function readManifest(text = readFileSync(FILE, 'utf8')): Manifest {
  const manifest = readYaml(text)
  const { display_information: display, features, oauth_config: oauth } = manifest as {
    display_information: Group
    features: Group & { bot_user: Group }
    oauth_config: Group & { scopes: { bot: string[] } }
  }
  return {
    scopes: oauth.scopes.bot,
    of: (botName, redirectUri, displayName = slackBotName(botName)) =>
      JSON.stringify({
        ...manifest,
        display_information: { ...display, name: shortName(botName, MAX_APP_NAME) },
        features: {
          ...features,
          bot_user: { ...features.bot_user, display_name: displayName }
        },
        oauth_config: { ...oauth, redirect_urls: [redirectUri] }
      })
  }
}

export function validSlackBotName(name: string): boolean {
  return name.length <= MAX_BOT_NAME && /^[a-z0-9 ._-]+$/i.test(name) && hasSlackUsername(name)
}

export function slackBotName(name: string): string {
  const latin = name.normalize('NFC').replace(/\p{Script=Cyrillic}/gu, (letter) => {
    const lower = letter.toLowerCase()
    const mapped = CYRILLIC[lower] ?? letter
    return letter === lower ? mapped : mapped.charAt(0).toUpperCase() + mapped.slice(1)
  })
  const display = shortName(latin.normalize('NFD').replace(/\p{M}/gu, '').replace(/[^\x00-\x7f]/g, ''), MAX_BOT_NAME)
  return hasSlackUsername(display) ? display : 'Orca bot'
}

// Slack replaces unsupported characters and cuts the resulting username to 21 characters.
const hasSlackUsername = (name: string): boolean => /[a-z0-9]/i.test(name.slice(0, MAX_SLACK_USERNAME))

/** A bot's name on one line, without characters nobody sees, cut between characters. */
export function shortName(name: string, max: number): string {
  const line = name
    .replace(/[\p{Cc}\s]+/gu, ' ')
    .replace(/[\p{Cf}\p{Cs}\p{Co}\p{Cn}]/gu, '')
    .trim()
  let short = ''
  for (const character of line) {
    if (short.length + character.length > max) {
      break
    }
    short += character
  }
  return short.trim() || 'Orca bot'
}

// ponytail: only what that file is made of, which is groups, lists of words, single values and comments.
// Anything else stops the server at its start. Take a YAML package if the file ever needs more.
function readYaml(text: string): Group {
  const root: Group = {}
  // The groups the current line is in, each with the last key read there: what a deeper line belongs to.
  const inside: { indent: number; group: Group; key: string }[] = [{ indent: 0, group: root, key: '' }]
  for (const written of text.split('\n')) {
    const line = written.replace(/(^|\s)#.*$/, '').trimEnd()
    if (!line) {
      continue
    }
    const indent = line.search(/\S/)
    while (inside.length > 1 && inside.at(-1)!.indent > indent) {
      inside.pop()
    }
    const parent = inside.at(-1)!
    const item = /^ +- (\S+)$/.exec(line)?.[1]
    if (item !== undefined && indent > parent.indent) {
      const list = (parent.group[parent.key] ??= []) as Scalar[]
      list.push(scalar(item))
      continue
    }
    const [, key, value] = /^ *(\w+):(?: +(.+))?$/.exec(line) ?? []
    if (!key) {
      throw new Error(`slack-manifest.yaml has a line this server can't read: ${line.trim()}`)
    }
    let { group } = parent
    if (indent > parent.indent) {
      group = parent.group[parent.key] = {}
      inside.push({ indent, group, key })
    } else {
      parent.key = key
    }
    if (value !== undefined) {
      group[key] = scalar(value)
    }
  }
  return root
}

const scalar = (word: string): Scalar =>
  /^(true|false|\d+)$/.test(word) ? (JSON.parse(word) as boolean | number) : word
