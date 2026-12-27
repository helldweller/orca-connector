import { createServer } from 'node:http'
import type { SlackBot } from '../slack/bot.js'
import type { TokenFile } from '../slack/setup.js'
import type { Store } from '../store/store.js'

const METRIC = 'orca_connector_slack_connected'

export function createMetricsServer(store: Store, tokenFile: TokenFile, bots: ReadonlyMap<string, SlackBot>) {
  return createServer((request, response) => {
    if (request.url?.split('?', 1)[0] !== '/metrics' || (request.method !== 'GET' && request.method !== 'HEAD')) {
      response.writeHead(404).end()
      return
    }
    try {
      const samples = new Map<string, boolean>()
      for (const { id, appId } of store.all<{ id: string; appId: string }>(
        "SELECT id, slack ->> 'appId' AS appId FROM bots WHERE slack IS NOT NULL"
      )) {
        samples.set(id, bots.get(id)?.hasSlackConnection(appId) ?? false)
      }
      for (const [id, pending] of Object.entries(tokenFile.pending())) {
        if (pending.app && !samples.has(id)) {
          samples.set(id, false)
        }
      }
      const lines = [
        '# HELP ' + METRIC + ' Whether a bot has a live Slack Socket Mode connection.',
        '# TYPE ' + METRIC + ' gauge'
      ]
      for (const [id, alive] of samples) {
        const label = id.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n')
        lines.push(METRIC + '{bot="' + label + '"} ' + Number(alive))
      }
      response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' }).end(lines.join('\n') + '\n')
    } catch {
      response.writeHead(500).end()
    }
  })
}
