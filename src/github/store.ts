import { randomBytes } from 'node:crypto'
import { chmodSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { SlackStore } from '../store/slack-store.js'
import { Refused, type Store } from '../store/store.js'
import { GitHubRefusal, OAUTH_TOKEN, type GitHubCredential, type GitHubUser, type Organization } from './client.js'

export const MAX_COMPUTERS = 10
const DAY_MS = 24 * 60 * 60_000
export const MEMBERSHIP_INTERVAL = DAY_MS
export const RETRY_INTERVAL = 60 * 60_000
export const UNCONFIRMED_MS = 7 * DAY_MS
export const WARNING_MS = DAY_MS
export const COMPUTER_NAME = /^[\p{L}\p{M}\p{N} ._-]{1,64}$/u

export type Member = GitHubUser & {
  suspended: number
  /** When GitHub last confirmed their membership. Null before the first sign-in. */
  confirmedAt: number | null
  /** When the log said that they are about to be suspended for want of a confirmation. */
  warnedAt: number | null
  /** What a 401 means so far: 0 there was none, 1 one of their own, 2 one that others got as well. */
  unauthorized: number
}
const MEMBER = `gm.id, gm.login, gm.suspended, gm.confirmed_at AS confirmedAt,
  gm.warned_at AS warnedAt, gm.unauthorized`
const LIVE = `gm.suspended = 0 AND EXISTS (SELECT 1 FROM github_computers gc JOIN computers c ON c.id = gc.computer_id
  WHERE gc.github_id = gm.id AND c.token_hash IS NOT NULL)`
type Computer = {
  id: number
  name: string
  storeName: string
  hostname: string | null
  seenAt: number
  hash: Uint8Array | null
  suspendedHash: Uint8Array | null
  epoch: number
  botNames: string
}
type OwnedBot = { id: string; computerId: number; slackName: string | null }

/** GitHub access tokens live beside the Slack token file, in their own private file. */
export class GitHubTokens {
  constructor(private readonly path: string) {}

  read(): Record<string, GitHubCredential> {
    try {
      chmodSync(this.path, 0o600)
      const tokens: unknown = JSON.parse(readFileSync(this.path, 'utf8'))
      if (!tokens || typeof tokens !== 'object' ||
          Object.entries(tokens).some(([id, credential]) => !/^[1-9]\d*$/.test(id) || !validCredential(credential))) {
        throw new Error()
      }
      return tokens as Record<string, GitHubCredential>
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
      // Neither a parser error nor a token belongs in the logs.
      throw new Refused('Cannot read the GitHub token file.')
    }
  }

  /** Called inside a database transaction, as with the Slack token file. */
  set(id: number, token: GitHubCredential): void {
    const tokens = { ...this.read(), [id]: token }
    const next = `${this.path}.${randomBytes(8).toString('hex')}.new`
    try {
      writeFileSync(next, `${JSON.stringify(tokens)}\n`, { flag: 'wx', mode: 0o600, flush: true })
      renameSync(next, this.path)
    } finally {
      rmSync(next, { force: true })
    }
  }
}

function validCredential(value: unknown): value is GitHubCredential {
  if (!value || typeof value !== 'object') return false
  const { token, refresh } = value as GitHubCredential
  return typeof token === 'string' && OAUTH_TOKEN.test(token) &&
    (refresh === undefined || (!!refresh && typeof refresh.token === 'string' && OAUTH_TOKEN.test(refresh.token) &&
      Number.isFinite(refresh.accessUntil)))
}

export class GitHubStore {
  constructor(private readonly store: Store) {}

  member(id: number): Member | undefined {
    return this.store.get<Member>(`SELECT ${MEMBER} FROM github_members gm WHERE gm.id = ?`, id)
  }

  ownerOf(storeName: string): { githubId: number; login: string; computer: number } | undefined {
    return this.store.get(`SELECT gm.id AS githubId, gm.login, c.id AS computer FROM computers c
      JOIN github_computers gc ON gc.computer_id = c.id JOIN github_members gm ON gm.id = gc.github_id
      WHERE c.name = ?`, storeName)
  }

  due(now: number): Member[] {
    const due = this.store.all<Member>(`SELECT ${MEMBER} FROM github_members gm
      WHERE gm.check_at <= ? AND ${LIVE} ORDER BY gm.check_at, gm.id LIMIT 8`, now)
    // A second 401 needs a successful comparison. People are checked at different times, so ask someone else too.
    const [only] = due
    if (due.length === 1 && only?.unauthorized === 1) {
      due.push(...this.store.all<Member>(`SELECT ${MEMBER} FROM github_members gm
        WHERE gm.id <> ? AND gm.check_at IS NOT NULL AND ${LIVE}
        ORDER BY gm.unauthorized, gm.confirmed_at DESC LIMIT 1`, only.id))
    }
    return due
  }

  nextSuspension(): number | null {
    return this.store.get<{ deadline: number | null }>(`SELECT min(max(gm.confirmed_at + ?,
      coalesce(gm.warned_at + ?, gm.confirmed_at))) AS deadline
      FROM github_members gm WHERE gm.confirmed_at IS NOT NULL AND ${LIVE}`, UNCONFIRMED_MS, WARNING_MS)!.deadline
  }

  orgs(): Map<string, number> {
    return new Map(this.store.all<Organization>('SELECT login, id FROM github_orgs').map(({ login, id }) => [login, id]))
  }

  /** From now on this name stands for this organization, whoever had it before. */
  acceptOrg({ login, id }: Organization): void {
    this.store.run('INSERT OR REPLACE INTO github_orgs (login, id) VALUES (?, ?)', login.toLowerCase(), id)
  }

  confirmed({ login, id }: GitHubUser, org: Organization, now: number): void {
    this.store.tx(() => {
      this.store.run('INSERT INTO github_orgs (login, id) VALUES (?, ?) ON CONFLICT DO NOTHING', org.login, org.id)
      // Someone else may have been the first to come in meanwhile.
      if (this.orgs().get(org.login) !== org.id) throw new GitHubRefusal('organization')
      this.store.run(`INSERT INTO github_members (id, login, confirmed_at, check_at) VALUES (?, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET login = excluded.login,
          confirmed_at = excluded.confirmed_at, check_at = excluded.check_at, warned_at = NULL, unauthorized = 0`,
        id, login, now, now + MEMBERSHIP_INTERVAL)
    })
  }

  /** GitHub gave no answer to go by. */
  unconfirmed({ id, warnedAt, unauthorized }: Member, now: number): void {
    this.store.run('UPDATE github_members SET check_at = ?, warned_at = ?, unauthorized = ? WHERE id = ?',
      now + RETRY_INTERVAL, warnedAt, unauthorized, id)
  }

  /** Updating the ordinary token field closes already-held polls and works across a rollback. */
  suspend(user: GitHubUser): number[] {
    return this.store.tx(() => {
      this.store.run('UPDATE github_members SET login = ? WHERE id = ?', user.login, user.id)
      if (!this.store.run('UPDATE github_members SET suspended = 1 WHERE id = ? AND suspended = 0', user.id)) return []
      this.store.run(`UPDATE github_computers SET suspended_hash =
        (SELECT token_hash FROM computers WHERE id = computer_id) WHERE github_id = ?`, user.id)
      return this.store.all<{ id: number }>(`UPDATE computers SET token_hash = NULL, hello_rev = hello_rev + 1
        WHERE id IN (SELECT computer_id FROM github_computers WHERE github_id = ? AND suspended_hash IS NOT NULL)
        RETURNING id`, user.id).map(({ id }) => id)
    })
  }

  saveCredential(id: number, credential: GitHubCredential, tokens: GitHubTokens): void {
    this.store.tx(() => tokens.set(id, credential))
  }

  signIn(user: GitHubUser, org: Organization, credential: GitHubCredential, tokens: GitHubTokens, now: number): number[] {
    return this.store.tx(() => {
      this.confirmed(user, org, now)
      this.store.run('UPDATE github_members SET suspended = 0 WHERE id = ?', user.id)
      const restored = this.store.all<{ id: number }>(`UPDATE computers
        SET token_hash = (SELECT suspended_hash FROM github_computers WHERE computer_id = computers.id),
            hello_rev = hello_rev + 1
        WHERE id IN (SELECT computer_id FROM github_computers WHERE github_id = ? AND suspended_hash IS NOT NULL)
        RETURNING id`, user.id).map(({ id }) => id)
      this.store.run('UPDATE github_computers SET suspended_hash = NULL WHERE github_id = ?', user.id)
      tokens.set(user.id, credential)
      return restored
    })
  }

  computers(owner: number): Computer[] {
    return this.store.all<Computer>(`SELECT c.id, gc.name, c.name AS storeName,
      json_extract(nullif(h.host, ''), '$[0]') AS hostname, c.seen_at AS seenAt,
      c.token_hash AS hash, gc.suspended_hash AS suspendedHash, coalesce(e.epoch, 0) AS epoch,
      coalesce(cd.bot_names, '{}') AS botNames
      FROM github_computers gc JOIN computers c ON c.id = gc.computer_id
      LEFT JOIN computer_hosts h ON h.computer_id = c.id
      LEFT JOIN computer_bot_names cd ON cd.computer_id = c.id
      LEFT JOIN computer_token_epochs e ON e.computer_id = c.id
      WHERE gc.github_id = ? ORDER BY gc.name, c.id`, owner)
  }

  bots(owner: number): OwnedBot[] {
    return this.store.all<OwnedBot>(`SELECT b.id, b.computer_id AS computerId, n.name AS slackName
      FROM github_computers gc JOIN bots b ON b.computer_id = gc.computer_id
      LEFT JOIN slack_bot_names n ON n.bot_id = b.id
      WHERE gc.github_id = ? ORDER BY b.id`, owner)
  }

  listed(computer: number, bots: readonly { id: string; name: string }[]): void {
    const names = JSON.stringify(Object.fromEntries(bots.map(({ id, name }) => [id, name.slice(0, 255)])))
    this.store.run(`INSERT INTO computer_bot_names (computer_id, bot_names) VALUES (?, ?)
      ON CONFLICT (computer_id) DO UPDATE SET bot_names = excluded.bot_names`, computer, names)
  }

  assign(name: string, user: GitHubUser): number {
    return this.store.tx(() => {
      const computer = this.store.get<{ id: number }>('SELECT id FROM computers WHERE name = ?', name)
      if (!computer) throw new Refused('No computer has that name.')
      if (this.store.get('SELECT 1 FROM github_computers WHERE computer_id = ?', computer.id)) {
        throw new Refused('That computer already has a GitHub owner.')
      }
      if (this.member(user.id)?.suspended) throw new Refused('That GitHub account is suspended.')
      this.checkRoom(user.id, name)
      this.store.run(`INSERT INTO github_members (id, login) VALUES (?, ?)
        ON CONFLICT (id) DO UPDATE SET login = excluded.login`, user.id, user.login)
      this.store.run('INSERT INTO github_computers (computer_id, github_id, name) VALUES (?, ?, ?)', computer.id, user.id, name)
      return computer.id
    })
  }

  unassign(name: string) {
    return this.store.tx(() => {
      const owner = this.ownerOf(name)
      if (!owner) throw new Refused('No computer with that name is assigned to a GitHub account.')
      const { name: displayName, suspended_hash: hash } = this.store.get<{ name: string; suspended_hash: Uint8Array | null }>(
        'SELECT name, suspended_hash FROM github_computers WHERE computer_id = ?', owner.computer
      )!
      // Only a computer created on the page has a different name in the CLI.
      if (displayName !== name) throw new Refused('This computer was created on the computers page.')
      this.store.run('DELETE FROM github_computers WHERE computer_id = ?', owner.computer)
      // The trigger allows a token to be restored after the link to the suspended member is gone.
      if (hash) {
        this.store.run('UPDATE computers SET token_hash = ?, hello_rev = hello_rev + 1 WHERE id = ?', hash, owner.computer)
      }
      return { ...owner, tokenRestored: !!hash }
    })
  }

  private checkRoom(owner: number, name: string): void {
    const computers = this.computers(owner)
    if (computers.length >= MAX_COMPUTERS) throw new Refused(`You can have up to ${MAX_COMPUTERS} computers.`)
    if (computers.some((computer) => computer.name === name)) throw new Refused('You already have a computer with that name.')
  }

  issue(owner: number, name: string): { id: number; token: string } {
    return this.store.tx(() => {
      this.checkRoom(owner, name)
      // Each owner can call a computer "laptop". The CLI still has a globally unique name for it.
      const storeName = `github:${owner}:${name}`
      if (this.store.get('SELECT 1 FROM computers WHERE name = ?', storeName)) {
        throw new Refused('That name is reserved by an administrator. Choose another.')
      }
      const token = this.store.issueToken(storeName)
      const { id } = this.store.get<{ id: number }>('SELECT id FROM computers WHERE name = ?', storeName)!
      this.store.run('INSERT INTO github_computers (computer_id, github_id, name) VALUES (?, ?, ?)', id, owner, name)
      return { id, token }
    })
  }

  changeToken(owner: number, id: number, replace: boolean, confirmed: (computer: Computer) => boolean) {
    return this.store.tx(() => {
      const computer = this.computers(owner).find((row) => row.id === id)
      if (!computer || !confirmed(computer)) throw new Refused('The computer or its token has changed. Check the list again.')
      if (!replace && !computer.hash) throw new Refused('This token has already been revoked.')
      if (computer.hash) this.store.revokeToken(computer.storeName)
      return { token: replace ? this.store.issueToken(computer.storeName) : undefined, hadToken: !!computer.hash }
    })
  }

  deletableComputer(owner: number, id: number): Computer {
    const computer = this.computers(owner).find((row) => row.id === id)
    if (!computer) throw new Refused('That computer is not in your list.')
    if (computer.hash || computer.suspendedHash) throw new Refused('Revoke this computer’s token before deleting it.')
    const blockers = this.store.all<{ id: string }>(`SELECT id FROM bots WHERE computer_id = ?
      AND (connected <> 0 OR slack IS NOT NULL) ORDER BY id`, id)
    if (blockers.length) {
      throw new Refused(`Disconnect these bots from Slack before deleting the computer: ${blockers.map((bot) => bot.id).join(', ')}. ` +
        'Issue a new computer token, use it in Orca to disconnect the bots, then revoke the token. ' +
        'You can also ask the server administrator to run slack remove <bot-id> for each bot.')
    }
    return computer
  }

  deleteComputer(owner: number, id: number, confirmed: (computer: Computer) => boolean) {
    return this.store.tx(() => {
      const computer = this.deletableComputer(owner, id)
      if (!confirmed(computer)) {
        throw new Refused('The computer or its token has changed. Check the list again.')
      }
      const bots = 'SELECT id FROM bots WHERE computer_id = ?'
      const botIds = this.store.all<{ id: string }>(bots, id).map((bot) => bot.id)
      const conversations = `SELECT external_id FROM conversations WHERE bot_id IN (${bots})`
      for (const table of ['slack_posts', 'replies', 'deliveries', 'prompts']) {
        this.store.run(`DELETE FROM ${table} WHERE external_id IN (${conversations})`, id)
      }
      for (const table of ['conversations', 'slack_inbox', 'slack_presses', 'slack_bot_names']) {
        this.store.run(`DELETE FROM ${table} WHERE bot_id IN (${bots})`, id)
      }
      for (const table of ['bots', 'computer_hosts', 'computer_bot_names', 'computer_token_epochs', 'github_computers']) {
        this.store.run(`DELETE FROM ${table} WHERE computer_id = ?`, id)
      }
      this.store.run('DELETE FROM computers WHERE id = ?', id)
      return { id, storeName: computer.storeName, botIds }
    })
  }

  nameBot(owner: number, id: string, name: string): boolean {
    return this.store.tx(() => {
      if (!this.store.get(`SELECT 1 FROM bots b JOIN github_computers gc ON gc.computer_id = b.computer_id
        WHERE gc.github_id = ? AND b.id = ?`, owner, id)) return false
      new SlackStore(this.store).setBotName(id, name)
      return true
    })
  }
}
