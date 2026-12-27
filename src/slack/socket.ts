// One bot's Socket Mode connection, on Node's own WebSocket. It answers Slack's pings by itself and
// announces them on a diagnostics channel, which is how a connection that died without a word is noticed.
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { setTimeout as sleep } from 'node:timers/promises'
import { SlackError, type SlackAnswer } from './api.js'

const PING = 'undici:websocket:ping'
const HELLO_WITHIN_MS = 15_000
// Slack pings several times a minute.
const SILENT_FOR_MS = 60_000
const MAX_BACKOFF_MS = 60_000
// A revoked token or Socket Mode switched off: only a person can fix it.
const NEEDS_A_PERSON_MS = 5 * 60_000

export type SocketOptions = {
  /** Asks Slack for the address of a new connection. */
  open: () => Promise<string>
  appId: string
  /** Keeps an event for good, before Slack is told it arrived. Throwing leaves it for Slack to repeat. */
  keep: (payload: SlackAnswer) => void
  /** Slack said hello on a new connection. Called before any event of it is kept. */
  connected: () => void
  /** Whether a socket that said hello is still usable, including during replacement. */
  connectionChanged: (alive: boolean) => void
  log: (event: string, facts: Record<string, string | number | undefined>) => void
  signal: AbortSignal
  silentForMs?: number
  backoffMs?: number
}

/** Stays connected until `signal` ends. Slack asks for a new connection every few hours: it is opened
 *  before the old one is let go. */
export async function runSocket(options: SocketOptions): Promise<void> {
  const { open, connectionChanged, log, signal, backoffMs = 1_000 } = options
  let failures = 0
  let old: Connection | null = null
  while (!signal.aborted) {
    let wait = 0
    try {
      const url = await open()
      if (signal.aborted) {
        break
      }
      const next = new Connection(url, options, (lost) => {
        if (old === lost) {
          connectionChanged(false)
        }
      })
      try {
        await next.ready
      } catch (error) {
        next.close()
        throw error
      }
      const previous = old
      old = next
      connectionChanged(true)
      previous?.close()
      log('slack-connected', { app: options.appId })
      const since = Date.now()
      const reason = await next.over
      log('slack-disconnected', { app: options.appId, reason })
      failures = Date.now() - since > 10_000 || reason === 'refresh' ? 0 : failures + 1
      wait = reason === 'link_disabled' ? NEEDS_A_PERSON_MS : failures ? delay(failures, backoffMs) : 0
    } catch (error) {
      const code = error instanceof SlackError ? error.code : (error as Error).message
      const stuck = (error instanceof SlackError && error.badToken) || code === 'wrong_app'
      failures++
      const limited = error instanceof SlackError ? error.retryMs : 0
      wait = stuck ? NEEDS_A_PERSON_MS : Math.max(limited, delay(failures, backoffMs))
      if (!signal.aborted) {
        const needed = error instanceof SlackError ? error.needed : undefined
        log('slack-connect-failed', { app: options.appId, code, needed })
      }
    }
    await sleep(wait, undefined, { signal }).catch(() => {})
  }
  old?.close()
}

const delay = (failures: number, base: number): number =>
  Math.min(MAX_BACKOFF_MS, base * 2 ** Math.min(failures - 1, 10)) * (0.5 + Math.random() / 2)

/** What Slack says of itself on a new connection: which app the app-level token belongs to. */
export async function appOfSocket(url: string): Promise<string> {
  const socket = new WebSocket(url)
  try {
    return await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no hello from Slack')), HELLO_WITHIN_MS)
      socket.onclose = () => reject(new Error('Slack closed the connection'))
      socket.onmessage = ({ data }) => {
        const message = parse(data)
        if (message.type === 'hello') {
          clearTimeout(timer)
          resolve(String(message.connection_info?.app_id))
        }
      }
    })
  } finally {
    socket.close()
  }
}

class Connection {
  /** Settles once Slack said hello, as the right app. */
  readonly ready: Promise<void>
  /** Why another connection is needed; this one may still bring events for a while. */
  readonly over: Promise<string>
  private readonly socket: WebSocket
  private readonly signal: AbortSignal
  private readonly stopped: () => void
  private readonly watch: NodeJS.Timeout
  private heardAt = Date.now()
  private readonly onPing = (message: unknown): void => {
    // Older releases of Node don't say whose ping it was; then it counts for every connection.
    const { websocket } = message as { websocket?: unknown }
    if (websocket === undefined || websocket === this.socket) {
      this.heardAt = Date.now()
    }
  }

  constructor(url: string, options: SocketOptions, lost: (connection: Connection) => void) {
    const { appId, keep, connected, log, signal, silentForMs = SILENT_FOR_MS } = options
    const hello = Promise.withResolvers<void>()
    const over = Promise.withResolvers<string>()
    this.ready = hello.promise
    this.over = over.promise
    const end = (reason: string): void => {
      if (reason !== 'refresh') {
        lost(this)
      }
      hello.reject(new Error(reason))
      over.resolve(reason)
    }
    this.stopped = () => end('stopped')
    this.signal = signal
    this.socket = new WebSocket(url)
    signal.addEventListener('abort', this.stopped)
    const helloTimer = setTimeout(() => end('no_hello'), HELLO_WITHIN_MS)
    hello.promise.catch(() => {}).finally(() => clearTimeout(helloTimer))
    subscribe(PING, this.onPing)
    this.watch = setInterval(() => {
      if (Date.now() - this.heardAt > silentForMs) {
        end('silent')
        this.close()
      }
    }, silentForMs / 4)
    this.socket.onclose = () => {
      this.release()
      end('closed')
    }
    this.socket.onmessage = ({ data }) => {
      this.heardAt = Date.now()
      const message = parse(data)
      switch (message.type) {
        case 'hello':
          if (message.connection_info?.app_id === appId) {
            connected()
            hello.resolve()
          } else {
            end('wrong_app')
          }
          return
        case 'disconnect':
          end(message.reason === 'link_disabled' ? 'link_disabled' : 'refresh')
          return
      }
      if (typeof message.envelope_id !== 'string') {
        return
      }
      try {
        if (message.type === 'events_api' || message.type === 'interactive') {
          keep(message.payload ?? {})
        }
      } catch (error) {
        const { name, code } = error as NodeJS.ErrnoException
        log('slack-event-not-kept', { app: appId, name, code })
        return
      }
      this.socket.send(JSON.stringify({ envelope_id: message.envelope_id }))
    }
  }

  close(): void {
    this.release()
    this.socket.close()
  }

  private release(): void {
    clearInterval(this.watch)
    unsubscribe(PING, this.onPing)
    this.signal.removeEventListener('abort', this.stopped)
  }
}

function parse(data: unknown): SlackAnswer {
  try {
    const value: unknown = JSON.parse(String(data))
    return typeof value === 'object' && value !== null ? (value as SlackAnswer) : {}
  } catch {
    return {}
  }
}
