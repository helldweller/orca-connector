import { createServer } from 'node:http'
import { GitHubStore } from '../github/store.js'
import type { SlackBot } from '../slack/bot.js'
import type { Store } from '../store/store.js'

const METRIC = 'orca_connector_slack_connected'
const SUSPENSION = 'orca_connector_github_suspension_timestamp_seconds'

export function createMetricsServer(store: Store, bots: ReadonlyMap<string, SlackBot>, githubEnabled: boolean) {
  const accounts = githubEnabled ? new GitHubStore(store) : undefined
  return createServer((request, response) => {
    if (request.url?.split('?', 1)[0] !== '/metrics' || (request.method !== 'GET' && request.method !== 'HEAD')) {
      response.writeHead(404).end()
      return
    }
    try {
      const lines = [
        '# HELP ' + METRIC + ' Whether a bot has a live Slack Socket Mode connection.',
        '# TYPE ' + METRIC + ' gauge'
      ]
      for (const { id, appId } of store.all<{ id: string; appId: string }>(
        "SELECT id, slack ->> 'appId' AS appId FROM bots WHERE slack IS NOT NULL"
      )) {
        const alive = bots.get(id)?.hasSlackConnection(appId) ?? false
        const label = id.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n')
        lines.push(METRIC + '{bot="' + label + '"} ' + Number(alive))
      }
      const deadline = accounts?.nextSuspension()
      if (deadline != null) {
        lines.push(`# HELP ${SUSPENSION} Earliest GitHub membership confirmation deadline, as a Unix timestamp.`,
          `# TYPE ${SUSPENSION} gauge`, `${SUSPENSION} ${deadline / 1000}`)
      }
      response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' }).end(lines.join('\n') + '\n')
    } catch {
      response.writeHead(500).end()
    }
  })
}
