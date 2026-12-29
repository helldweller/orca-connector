// A file of credentials beside the database, encrypted if the server has a key. Without one it stays open.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { chmodSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { Refused } from './store.js'

const KEY = 'ORCA_CONNECTOR_ENCRYPTION_KEY'
// An encrypted file is this line: format, key id, then the nonce, tag and ciphertext in base64. It isn't JSON,
// so a version without encryption refuses it and never writes over it.
const NAME = 'orca-connector-encrypted '
const FORMAT = `${NAME}v1 `
const LINE = /^orca-connector-encrypted v1 ([0-9a-f]{8}) ([\w+/=]+)\n$/
const NONCE_BYTES = 12
const TAG_BYTES = 16

/** The first key encrypts. A second one, of before a change, only reads. None: the files stay open. */
export function encryptionKeys(env = process.env): Buffer[] {
  const key = keyFrom(KEY, env)
  const previous = keyFrom(`${KEY}_PREVIOUS`, env)
  if (!key && previous) {
    throw new Refused(`${KEY}_PREVIOUS is only for changing the key: set the new one too.`)
  }
  return [key, previous].filter((each) => each !== undefined)
}

/** From the variable, or from the file that the same one with _FILE names. */
function keyFrom(name: string, env: NodeJS.ProcessEnv): Buffer | undefined {
  const file = env[`${name}_FILE`]
  let text = env[name]
  if (text !== undefined && file !== undefined) {
    throw new Refused(`Set ${name} or ${name}_FILE, not both.`)
  }
  if (file !== undefined) {
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      throw new Refused(`Cannot read the file that ${name}_FILE names.`)
    }
  }
  if (text === undefined) {
    return undefined
  }
  text = text.trim()
  const key = Buffer.from(text, 'base64')
  if (key.length !== 32 || key.toString('base64') !== text) {
    const where = file === undefined ? name : `The file that ${name}_FILE names`
    throw new Refused(`${where} must hold exactly 32 bytes in base64. Make a key with: openssl rand -base64 32`)
  }
  return key
}

/** Tells a wrong key from a damaged file, and nothing about the key itself. */
const idOf = (key: Buffer): string =>
  createHash('sha256').update('orca-connector key id\n').update(key).digest('hex').slice(0, 8)

/** The server and the command line both write it: only inside a transaction of the database, which keeps the
 *  other out. */
export abstract class SecretFile {
  constructor(
    readonly path: string,
    /** Part of what is authenticated, so that one file can't take another's place. */
    private readonly purpose: string,
    protected readonly keys: readonly Buffer[]
  ) {}

  /** What the file holds. Throws, without quoting it, when that isn't what belongs there. */
  abstract read(): unknown

  /** Undefined when there is no file yet. */
  protected load(): string | undefined {
    const text = this.raw()
    return text?.startsWith(NAME) ? this.open(text) : text
  }

  protected save(text: string): void {
    const [key] = this.keys
    this.replace(key ? this.seal(text, key) : text)
  }

  /** Stops whoever is about to change something when the key is wrong or missing, or the file damaged. Without
   *  encryption, that is up to whoever reads the file. */
  check(): void {
    if (this.keys.length || this.encrypted()) {
      this.read()
    }
  }

  /** Encrypts a file that is open, or under the previous key. Says whether it was. For a file that was checked. */
  encrypt(): boolean {
    const [key] = this.keys
    if (!key) {
      return false
    }
    const due = this.raw()?.startsWith(`${FORMAT}${idOf(key)} `) === false
    if (due) {
      this.save(this.load()!)
    }
    // A write of an earlier version that was cut short may have left the tokens in one of these.
    const folder = dirname(this.path)
    const file = basename(this.path)
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const isOurs = entry.name.startsWith(file) && /^(\.[0-9a-f]{16})?\.new$/.test(entry.name.slice(file.length))
      if (isOurs && !entry.isDirectory()) {
        rmSync(join(folder, entry.name))
      }
    }
    return due
  }

  /** Puts the file back as it is without a key. Says whether it was encrypted. For a file that was checked. */
  decrypt(): boolean {
    if (!this.encrypted()) {
      return false
    }
    this.replace(this.load()!)
    return true
  }

  private encrypted(): boolean {
    try {
      return readFileSync(this.path, 'utf8').startsWith(NAME)
    } catch {
      return false
    }
  }

  private raw(): string | undefined {
    try {
      if (this.keys.length && lstatSync(this.path).isSymbolicLink()) {
        throw new Refused(
          `${this.path} is a symbolic link, and the file it points to would stay open. ` +
            'To use an encryption key, put that file here in place of the link.'
        )
      }
      chmodSync(this.path, 0o600)
      return readFileSync(this.path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined
      }
      throw error
    }
  }

  /** Whatever stops it, the file is the old one or the new one, whole. */
  private replace(text: string): void {
    const next = `${this.path}.new`
    try {
      // Always a file of our own making, whatever was left or put there.
      rmSync(next, { force: true })
      writeFileSync(next, text, { flag: 'wx', mode: 0o600, flush: true })
      renameSync(next, this.path)
    } finally {
      rmSync(next, { force: true })
    }
  }

  private seal(text: string, key: Buffer): string {
    const nonce = randomBytes(NONCE_BYTES)
    const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES }).setAAD(this.label(key))
    const sealed = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
    return `${FORMAT}${idOf(key)} ${Buffer.concat([nonce, cipher.getAuthTag(), sealed]).toString('base64')}\n`
  }

  private open(line: string): string {
    if (!this.keys.length) {
      throw new Refused(
        `${this.path} is encrypted and there is no key. Set ${KEY} or ${KEY}_FILE to the key it was encrypted with. ` +
          'Do not delete the file: it holds the only copy of the tokens.'
      )
    }
    const [, id, data = ''] = LINE.exec(line) ?? []
    const key = this.keys.find((each) => idOf(each) === id)
    if (id && !key) {
      throw new Refused(
        `${this.path} is encrypted with a different key: its key id is ${id}, not ${this.keys.map(idOf).join(' or ')}. ` +
          `Set ${KEY} to that key. If you are changing the key, set ${KEY}_PREVIOUS to it.`
      )
    }
    const bytes = Buffer.from(data, 'base64')
    try {
      if (!key || bytes.toString('base64') !== data) {
        throw new Error()
      }
      const nonce = bytes.subarray(0, NONCE_BYTES)
      const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES })
        .setAAD(this.label(key))
        .setAuthTag(bytes.subarray(NONCE_BYTES, NONCE_BYTES + TAG_BYTES))
      return Buffer.concat([decipher.update(bytes.subarray(NONCE_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8')
    } catch {
      throw new Refused(
        `${this.path} is encrypted, but it is damaged, is not the ${this.purpose} token file, or is from a newer ` +
          'version of orca-connector. Restore it from a backup.'
      )
    }
  }

  private label(key: Buffer): Buffer {
    return Buffer.from(`${FORMAT}${idOf(key)} ${this.purpose}`)
  }
}
