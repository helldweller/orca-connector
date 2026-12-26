# orca-connector

Self-host the Slack connector for [Orca](https://github.com/stablyai/orca). This unofficial server
supports Orca v1.4.323 and v1.4.322. The internal protocol can change in any release. Build
[the Orca fork](https://github.com/helldweller/orca) using its build instructions. The fork lets you
set the connector address and token under Settings → Bots.

## Run it

### With Docker

Install Docker with the Compose plugin. On the connector host, run these commands in Bash.

```sh
git clone https://github.com/helldweller/orca-connector.git
cd orca-connector
docker compose up --build --wait

orca-connector() {
  docker compose exec -T connector orca-connector "$@"
}
```

The service publishes `http://127.0.0.1:8787`. In `.env` next to `compose.yaml`, set
`ORCA_CONNECTOR_PORT` to change the host port and `ORCA_CONNECTOR_PUBLIC_URL` for a proxy.
The named volume at `/data` holds the database and Slack tokens across container replacements.
Docker restarts a running service after a reboot, unless you stopped it.

### Without Docker

Install Node.js 24 and clone as above. Start the server in a terminal in the checkout.

```sh
npm ci && npm run build
node --disable-warning=ExperimentalWarning dist/src/cli/main.js serve
```

The server does not restart automatically. In a second terminal in the checkout, define the CLI.

```sh
orca-connector() {
  node --disable-warning=ExperimentalWarning dist/src/cli/main.js "$@"
}
```

Use the same database path for the server and CLI via `ORCA_CONNECTOR_DB` or `--db`. It defaults to
`orca-connector.db` in the checkout. The server defaults to `127.0.0.1:8787`. Change it with `--port`.

### Reach it from another computer

Keep the published port on loopback. Run an HTTPS proxy, for example
`caddy reverse-proxy --from connector.example.net --to 127.0.0.1:8787`. Set the public URL to
`https://connector.example.net` (`--public-url` without Docker). Allow 4 MB requests and at least
60 seconds without a response. Orca and your browser need access to the proxy.

## Connect a bot to Slack

1. Issue a token for the Orca computer and save it when printed. Create the bot in Orca and find its
   ID with `orca-ide bot list --json` on Linux. In Slack, find your own ID under **Copy member ID** in
   your profile. Substitute both IDs below.

   ```sh
   orca-connector token issue desk </dev/null
   bot_id='your-orca-bot-id'
   owner='U0OWNER'
   orca-connector bot add "$bot_id" --computer desk --owner "$owner"
   ```

2. Create one app per bot at [api.slack.com/apps](https://api.slack.com/apps) via **From a manifest**.
   Paste [slack-manifest.yaml](slack-manifest.yaml), change the names and install the app. Copy the
   **Bot User OAuth Token** (`xoxb-…`) from **OAuth & Permissions**. In **Basic Information →
   App-Level Tokens**, generate an `xapp-…` token with `connections:write`. Invite the app to its
   channel (`/invite @My Orca bot`) and copy the channel ID.

3. Paste each token when prompted. Keep Slack tokens out of `.env` and command arguments.

   ```sh
   channel='C0123ABCD'
   (
     read -rsp 'Bot User OAuth Token: ' slack_bot_token || exit
     printf '\n' >&2
     read -rsp 'App-Level Token: ' slack_app_token || exit
     printf '\n' >&2
     printf '%s\n' "$slack_bot_token" "$slack_app_token"
   ) | orca-connector slack add "$bot_id" --channel "$channel"
   ```

   Restart with `docker compose restart connector` after `slack add` or `slack remove`.
   Without Docker, stop and relaunch `serve`.

4. Under **Settings → Bots → Your own connector server** for the computer hosting the bot, enable
   the server, enter its URL and the computer token, save and restart Orca. Open the bot, choose
   **Connect Slack** and press **Update in Slack**. The browser confirms the connection.

5. As the owner, mention the bot in the configured channel. Look for **Working on it…**, then its reply.

| Slack permission | What it is for |
| --- | --- |
| `connections:write` (app token) | Open the Socket Mode connection for events and buttons |
| `app_mentions:read` | Receive channel mentions |
| `chat:write`, `reactions:write` | Post, change and delete the bot's messages, and add reactions |
| `users:read` | Find people, check workspace membership and reject guests, bots and external users |
| `groups:history`, `channels:history`, `im:history` | Read private channel, public channel and DM history, respectively |
| `groups:read`, `channels:read` | Check private and public channel membership and whether the channel is shared externally |
| `im:read` (optional) | Recover missed first-time DMs |

## Try a bot without Slack

Use `U0OWNER` in step 1, skip steps 2 and 3, then do step 4 with the test workspace.

```sh
orca-connector send "$bot_id" --as U0OWNER "Reply with hello"
orca-connector show "$bot_id"
```

When switching to Slack, disconnect the test workspace in Orca and repeat `bot add` with your
real Slack member ID as `--owner`, then create and connect the app. Only the server operator
can use the local test commands, which trust the supplied `--as` ID.

## Operate the server

Follow `docker compose logs -f connector`, or read the native server's terminal. If `slack-error`
reports `missing_scope`, add the scope named in `needed` and reinstall the Slack app.

### Update

The stopped volume's archive contains private Slack tokens and messages. Keep it private.
Run the whole chain so a backup failure stops the update.

```sh
stamp=$(date -u +%Y%m%dT%H%M%SZ) &&
archive="../orca-connector-data-$stamp.tar.gz" &&
docker compose stop &&
(umask 077; set -C; docker compose run --rm --no-deps -T --entrypoint tar connector -czf - -C /data . > "$archive") &&
tar -tzf "$archive" >/dev/null &&
image=$(docker compose config --images) &&
docker image tag "$image" "orca-connector:rollback-$stamp" &&
git pull --ff-only &&
docker compose up --build --wait
```

If the copy fails, the server stays stopped. Run `docker compose start` to bring it back.

### Roll back

Use the timestamp of the chosen archive and its matching image. The fresh project gets its own
volume and keeps the original port and public URL. Use a new project name if retrying a failed
restore.

```sh
stamp='20261227T120000Z' &&
archive="../orca-connector-data-$stamp.tar.gz" &&
project="orca-connector-rollback-$(date -u +%Y%m%dt%H%M%Sz)" &&
docker compose stop &&
image=$(docker compose -p "$project" config --images) &&
docker image tag "orca-connector:rollback-$stamp" "$image" &&
docker compose -p "$project" run --rm --no-deps -T --entrypoint tar connector -xzf - -C /data < "$archive" &&
printf '\nCOMPOSE_PROJECT_NAME=%s\n' "$project" >> .env &&
unset COMPOSE_PROJECT_NAME &&
docker compose up --no-build --wait
```

The project name in `.env` applies in new terminals. Define the CLI wrapper again as needed.
Without Docker, stop `serve` and CLI writes, note `git rev-parse HEAD`, and back up the database,
any WAL and SHM files, and `orca-connector.db.slack.json`. Then `git pull --ff-only` and rebuild.
To roll back, check out the saved revision, restore into an empty data directory and rebuild.
An earlier version run on the current database instead forgets what `orca slack post` sent after
`--keep-days`, so `edit` and `delete` refuse those posts.

## Keep it away from the agents

Run the connector on a separate machine that agent accounts cannot log in to. One deceptive
message can be enough to make an agent with local access read tokens, change access limits or
approve its own command. An agent running as the same user as the native server can read all
its data. The same UID on a Linux Docker host can also expose container data through `/proc`.
Keep the checkout, data and admin credentials out of the agents' reach. The connector needs
outbound access only to `slack.com` and `*.slack.com` on port 443.

Run these checks as the agent account. Ask the server operator for its host PID, shown by `docker
compose top connector`, and replace `12345` with that PID. Use the same SSH targets and aliases
available to the agent.

```sh
id -nG "$(id -un)"
id -u
docker context ls
docker info --format '{{.ServerVersion}}'
sudo -n -l
ls /proc/12345/root/data
ssh -o BatchMode=yes -o ConnectTimeout=5 connector-admin@connector.example.net true
```

Check for no privileged groups (`docker`, `libvirt`, `lxd`, `disk`), no passwordless admin
access and no matching server UID (10001 in the image). Repeat `docker --context NAME info` for
each context that controls the host and look for access denied. The `ls` command and SSH should
report `Permission denied`.
A timeout or an unavailable context proves little about what the agent can access later.
[Docker guidance on the docker group](https://docs.docker.com/engine/install/linux-postinstall/)

A stolen computer token from the Orca profile can read that computer's bot deliveries, impersonate
it in replies and show a fake Slack approval card that gets the owner to approve a different
command. With `--allow-listed`, it can also add its holder to the list of people who may ask. A fork
build that binds the approval button to the command rejects the substituted approval. Until you use
such a build, protect the token as a credential that can authorize command execution. The token
grants no direct access to other computers' bots, Slack credentials or the admin CLI. If it leaks,
run `token revoke`, issue a replacement and update Orca.

## In Slack

- Mention the bot to start a thread, then continue there without mentions. DMs need no mention.
  The bot sees thread history with each author's access marked. Everyone in the channel can read replies.
- **Stop** targets the displayed turn. Only the owner can use it or answer a question with buttons.
  Slack supports **Allow once** and **Reject** when Orca sends the full command and suitable options.
  Answer in Orca when the card cannot show the full question or command, and give lasting permission there.
- Text waits until a blocking question closes. If the card says the turn can go on, the next message
  from someone who may ask answers the question. Buttons expire when their question closes or changes.
- After reconnecting, the server reads missed messages in the bot's channels, known DMs and threads
  from the last 7 days. Orca gets at most 24 hours of missed messages. Press missed buttons again.
  Look for `slack-caught-up` and `slack-catch-up-limited` in the log.
- The owner can ask. Use `--allow-listed` to include people listed in Orca and `--only-owner` to revert.
  Guests, bots, deactivated accounts and external users are refused. Shared external channels and group
  DMs are refused. `slack limit` changes these limits without a restart. `--channel` replaces the whole
  list, so name every place at once: `--channel C0123ABCD --channel dm` keeps the channel and DMs.
- Logs hold IDs and outcomes. Messages and replies are kept for 7 days (`--keep-days`) and old
  data is pruned to stay within the database budget (`--max-db-mb`, default 500).

## What the agent can do in Slack

In a bot's chat, `orca bot connectors` lists the bot's workspace, its channels and who may ask it.
`orca slack` works in the same places where people may ask the bot, and nowhere else.

| Command | Notes |
| --- | --- |
| `find`, `check` | Channels the bot is in and full members of the workspace, by name, ID or link |
| `read` | A channel, a thread or one message, with `--before` for older ones. Files show by name only |
| `post` | Up to 11,000 characters, 40 posts per channel in ten minutes. `@here` and other group mentions don't ping. Replies under a post need a mention to reach the bot |
| `edit`, `delete` | Only messages sent with `orca slack post` in the last 90 days, never approval cards, status or answers |
| `react` | A common emoji or its `:shortcode:` |

- Someone who may ask the bot can have it read every channel it works in, including private channels
  they aren't in. Direct messages can be read only from that person's own chat with the bot there, and
  the owner's also from the owner's other chats.
- The bot can write directly only to people who may ask it and who wrote to it first. Starting that
  conversation from here would take `im:write`.
- Files, search by words, cards, reply buttons, scheduled posts, pins, canvases and lists are not
  supported. Orca turns most of them down itself and calls this server "Orca Cloud" when it does.
- **Who can ask** in Orca finds full members only, since the server refuses everyone else. In a large
  workspace the first search may be incomplete. Search again to read further. The list has no effect until
  `orca-connector slack limit "$bot_id" --allow-listed`, which needs no tokens and no restart.

## Develop

```sh
npm ci
npm run typecheck
npm test
scripts/update-contract.sh v1.4.323
```

Orca's schemas in `src/contract/` and client fixture in `test/orca-client.generated.mjs` are generated
from the release tag. The server implements the Slack delivery loop and the `orca slack` commands above.
Automations and other connectors are unsupported. For Slack approvals, the fork supplies the optional
`command`, `cwd` and `options[].intent` fields of the approval prompt.

MIT. Copied Orca code is covered by [Orca's MIT license](src/contract/LICENSE).
