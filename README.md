# orca-connector

A small server that [Orca](https://github.com/stablyai/orca) can use in place of its hosted connector
service, so messages for your bots go through a machine you run. It connects bots to Slack.

> **Unofficial.** This project is not made or supported by the makers of Orca or Slack. It speaks Orca's
> internal connector protocol, which can change in any release. It supports Orca v1.4.323 and v1.4.322.

> **Early.** Mentions, threads, direct messages, answers, and buttons for questions and Stop work. Files,
> `orca slack` commands and Slack automations don't work yet.

Build [the Orca fork](https://github.com/helldweller/orca/tree/helldweller/orca-1.4.323) for the
computer that will host the bots. Follow its [build instructions](https://github.com/helldweller/orca/blob/helldweller/orca-1.4.323/docs/development.md).
The fork lets you set the connector address and token under Settings → Bots.

## Run it

### With Docker

Install Docker with the Compose plugin. On the connector host, run the following in Bash.

```sh
git clone https://github.com/helldweller/orca-connector.git
cd orca-connector
docker compose up --build --wait

orca-connector() {
  docker compose exec -T connector orca-connector "$@"
}
```

The service publishes `http://127.0.0.1:8787`. Set `ORCA_CONNECTOR_PORT` to change the host port
and `ORCA_CONNECTOR_PUBLIC_URL` if a proxy serves it at a different address. Set them in `.env` next
to `compose.yaml` or export them before running Compose. Use the resulting URL in Orca. The named
volume mounted at `/data` holds the database and Slack tokens across container replacements.

### Without Docker

Install Node.js 24 and clone the repository as above. From the checkout, build and run the server.

```sh
npm ci
npm run build
node --disable-warning=ExperimentalWarning dist/src/cli/main.js serve
```

Leave it running. In a second terminal in the same checkout, define the command for the next steps.

```sh
orca-connector() {
  node --disable-warning=ExperimentalWarning dist/src/cli/main.js "$@"
}
```

Every command opens `orca-connector.db` in the checkout by default. If you choose a different path with
`ORCA_CONNECTOR_DB` or `--db`, use the same path for the server and the CLI. `serve` defaults to
`http://127.0.0.1:8787`. Use `--port` for a different port and `--public-url` for an HTTPS proxy.

### Reach it from another computer

Keep the server's published port on loopback. Put an HTTPS proxy in front, for example
`caddy reverse-proxy --from connector.example.net --to 127.0.0.1:8787`, and set the public URL to
`https://connector.example.net`. The proxy must allow a response to stay silent for 60 seconds and
request bodies of 4 MB. Orca and your browser need access to the proxy. The server connects out to
Slack with Socket Mode. [Slack Socket Mode guide](https://docs.slack.dev/apis/events-api/using-socket-mode/)

## Connect a bot to Slack

1. Issue a token for the Orca computer. Create the bot in Orca and get its ID with `orca bot list --json`.
   Register it with your Slack member ID (in Slack, open your profile and choose **Copy member ID**).

   ```sh
   orca-connector token issue desk
   bot_id='your-orca-bot-id'
   owner='U0OWNER'
   orca-connector bot add "$bot_id" --computer desk --owner "$owner"
   ```

   Save the computer token when it is printed. To try the connector before setting up Slack, use
   [Try a bot without Slack](#try-a-bot-without-slack).

2. Create one Slack app per bot at [api.slack.com/apps](https://api.slack.com/apps). Choose **Create New
   App → From a manifest**, paste [slack-manifest.yaml](slack-manifest.yaml), and change the two names.
   Install the app in your workspace. Copy the **Bot User OAuth Token** (`xoxb-…`) from **OAuth &
   Permissions**. In **Basic Information → App-Level Tokens**, generate an `xapp-…` token with
   `connections:write`. Invite the app to the channel where it will work (`/invite @My Orca bot`) and
   copy that channel's ID.

3. Paste each Slack token when prompted. The command reads them from standard input with echo off.
   Keep both tokens out of `.env` and command arguments.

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

   The command checks the app, the owner and the channel. Restart the server after `slack add` or
   `slack remove` with `docker compose restart connector`, or stop and relaunch the native `serve` command.

4. In the Orca fork, open **Settings → Bots → Your own connector server** for the computer hosting the
   bot. Enable it, enter the URL and the computer token from step 1, save and restart Orca. Open the bot,
   choose **Connect Slack** and press **Update in Slack**. The browser should show that the bot is
   connected. This enables polling for the bot.

5. From the owner's Slack account, mention the bot in the configured channel with a short question. Look
   for **Working on it…** and then an answer in the thread.

## Operate the server

Follow the log with `docker compose logs -f connector`. Without Docker, `serve` writes to the terminal.
If the bot stays silent, look for `slack-error`. With `missing_scope`, `needed` names the permission to
add. Reinstall the app after adding it. The optional `im:read` scope helps recover missed first-time DMs.

Before updating, stop the service and back up the entire data volume. Keep the archive private. It
contains Slack tokens and messages. Keep the current image for rollback, then update and rebuild.

```sh
docker compose stop
(umask 077; set -C; docker compose run --rm --no-deps -T --entrypoint tar connector -czf - -C /data . \
  > ../orca-connector-data.tar.gz)
docker image tag "$(docker compose config --images)" orca-connector:rollback
git pull --ff-only
docker compose up --build --wait
```

Choose a new archive filename for each backup. To roll back, stop the updated service and restore the
matching archive into a fresh Compose project's volume using the saved image. Use the same port and
public URL as before. Keep using the rollback project name for subsequent commands.

```sh
docker compose stop
export COMPOSE_PROJECT_NAME=orca-connector-rollback
docker image tag orca-connector:rollback "$(docker compose config --images)"
docker compose run --rm --no-deps -T --entrypoint tar connector -xzf - -C /data \
  < ../orca-connector-data.tar.gz
docker compose up --no-build --wait
```

Without Docker, stop `serve` and finish any CLI writes. Back up `orca-connector.db` and its sibling
`orca-connector.db.slack.json` if present (include any `-wal` and `-shm` files). Note `git rev-parse HEAD`,
then run `git pull --ff-only` and the build steps above. To roll back, stop the server, check out the
saved revision, restore that backup to an empty data directory, rebuild and start with that database path.

## In Slack

- Mention the bot to start. It answers in the thread, and goes on there without another mention. Direct
  messages need none.
- The agent receives the thread history with each author's access marked.
- "Working on it…" goes once there is an answer. An ending without one is said in words. Its **Stop** button
  is there once Orca says which turn runs, and stops that one and no later one.
- When the agent asks for permission or a choice, the thread shows the question with a button for each
  option. Once it is answered, in Slack or in Orca, or its turn is over, the buttons go and the message says
  what was chosen and by whom. One that changes, or is asked again in a later turn, gets a new message; the
  buttons of the old one do nothing.
- If Orca restarts while waiting for an answer, the card asks you to answer in Orca.
- For a question that holds up the turn, text goes to the agent after the question closes. If the card says
  the turn can go on, the next message to the bot from someone who may ask answers the question.
- A permission can be given from Slack only when Orca sends the whole command, in a field that Orca itself
  doesn't have yet (see [What Orca can call](#what-orca-can-call)). Without it the thread only says that the
  agent asks, and the owner answers in Orca. The command stands apart from what the agent says about it, and
  characters that would hide part of it are written out.
- Choose **Allow once** or **Reject** in Slack. Give lasting permission in Orca. Answer there too if the
  choices look alike or the card can't show the whole question.
- An answer or a stop that Orca doesn't take within five minutes of the press does nothing. If nobody can
  tell whether an answer arrived, the card says so.
- A bot's words never notify a whole channel or a user group.

### After a stop

Slack sends no event of what is written while the server is off or its connection is broken. So after each
connection the server reads what it missed, and treats it as if it had just come: the same people may ask, in
the same places, and a thread keeps its order.

For messages it ignores as unrelated to the bot, the server keeps only the channel and time for 7 days
so it doesn't take them for missed messages later.

- It reads the channels the bot is in, the direct messages it was asked in before, and its threads of the last
  7 days. A first mention inside a thread that is older than the stop isn't found; mention the bot again.
- Nothing older than 24 hours reaches the agent, waiting for its computer included. The log says how much of
  it there was: `tooOld` of `slack-caught-up`.
- An edited message counts as it reads now, a deleted one not at all. One the bot was silent to when it came
  stays that way, also if it is edited or its author may ask by now. So does one by someone
  who has left the channel, and one from before the bot came there, if Slack's history shows it joining.
- Buttons pressed meanwhile are lost. Press again.
- A bot new in Slack, or connected again in Orca, starts from that moment. So does every bot when this server
  is brought up to date from a version that didn't read what it missed.
- If the app lacks a permission for this, the log names it once, in `slack-catch-up-limited`. The rest works.

## Who can wake a bot

A bot can run commands on its computer, and Orca trusts this server to decide who may ask it.

- The owner given to `bot add` may ask. No one else may, unless you say `--allow-listed`: then the people
  Orca lists under the bot's "Who can ask" may too. `--only-owner` takes that back.
- Guests, bots, deactivated accounts and people of other companies may never ask, even when listed.
- With `--channel`, the bot is silent everywhere else. Repeat it for more channels. `--channel dm` stands
  for direct messages, which are off too unless listed. `--all-channels` lifts this.
- `slack limit <bot id>` changes these without a restart. What you leave out stays as it is, there and when
  `slack add` brings new tokens. It holds for answers still on their way too. A channel you add is checked
  with Slack first. Taking one away, or going back to `--only-owner`, asks nothing and works offline.
- A channel shared with another company, or a group direct message, is never heard and never answered. If
  Slack doesn't say what a channel is, the answer waits.
- Only the owner can press the buttons, whoever else may ask. The server goes by who Slack says pressed, and
  checks again that they are a full member, are in the channel, and that the bot is still allowed there.
  Anyone else gets a note only they can see.
- Anyone else who mentions the bot gets a short note only they can see. What they wrote isn't stored; the
  agent may later read it in the thread, marked as from someone without access.
- Someone who loses access, or a bot that is disconnected, also loses the messages that are still waiting.
- One person can send a bot 30 messages in ten minutes. A bot can post 10 messages of its own in a turn
  besides its answer, and one answer can mention five people.
- Running `bot add` again changes a bot's owner or computer, and takes back every message still waiting.

Everyone in a channel can read the answers. In a thread the bot takes part in, each message of someone who
may ask is a request to it, also one meant for somebody else.

## Security

### Keep it away from the agents

Anyone with the connector's local CLI and data access can read the Slack tokens, change access limits
and queue an approval for their own command. Keep the data and the server admin account separate from
agents. A container on the same host provides no protection from an agent account in the `docker`
group, with passwordless `sudo`, or with SSH access to the connector host. In those cases, run the
connector on a separate machine that the agent account cannot log in to. Keep its credentials and
writable directories out of the agents' reach. [Docker's guidance on the docker group](https://docs.docker.com/engine/install/linux-postinstall/)

Run these checks as the agent account. Replace the SSH target with each login the agent could use on
the connector host.

```sh
id -nG
docker --host unix:///var/run/docker.sock info --format '{{.ServerVersion}}'
sudo -n -l
ssh -o BatchMode=yes -o ConnectTimeout=5 connector-admin@connector.example.net true
```

Look for no `docker` group, permission denied on the Docker socket, and `sudo` reporting that a password
is required or the account cannot use `sudo`. A server version or a passwordless rule that grants access
to the connector host means the agent can reach the data. Check any other Docker sockets or contexts
the agent can use. SSH should report `Permission denied` for every usable login. A timeout alone does
not establish that login is denied.

The computer token is saved in the Orca profile. A stolen token lets someone impersonate that computer,
poll for its bots' messages and acknowledge them, report fabricated events or replies, and connect or
disconnect its bots from Slack. It can also change the reported list of members that can ask when
`--allow-listed` is enabled. The token grants no access to other computers' bots, Slack credentials or
the server's admin CLI. The HTTP API has no route to create a new request as the Slack owner or submit
an owner's approval. The server stores only the computer token's hash. Use `token revoke` to cut off a
leaked token, then issue a replacement and update Orca.

The database and its Slack token file (`orca-connector.db.slack.json`) are owner-readable. Logs hold IDs
and outcomes. Messages and answers are deleted after 7 days (`serve --keep-days`). The server prunes old
data to keep database usage under 500 MB (`--max-db-mb`).

## Try a bot without Slack

A bot without a Slack app can be talked to from the command line. In step 1 above, use `U0OWNER` as
the owner. Skip the Slack app and token steps and do step 4, including **Update in Slack** for the test
workspace. Then send a message and inspect the deliveries and replies.

```sh
orca-connector send "$bot_id" --as U0OWNER "Reply with hello"
orca-connector show "$bot_id"
```

Use the conversation ID printed by `send` with `send --conversation`, `answer` or `stop`. See
`orca-connector --help` for arguments. These local commands trust whoever runs them to supply the
asking user's ID. Before giving this bot a Slack app, disconnect the test workspace in Orca.

## What Orca can call

| Orca calls | Answer |
| --- | --- |
| `PUT hello`, `POST poll`, `acks`, `events`, `replies` | The full delivery loop: `start`, `send`, `answer`, `cancel` |
| `GET`, `DELETE …/slack`, `POST …/slack/apps` | The bot's Slack app |
| `POST actions` | Refuses every action; Orca isn't offered it |
| `GET access-requests`, `GET …/slack/members`, `PUT …/avatar` | Empty lists, and an avatar that is ignored |
| Anything else | A bare 404, which Orca reads as "not available" |

The hello announces `threads.owner`, `answers.long` and `replies.outbox`. Orca turns down anything else
by itself. Automation triggers, webhooks, bot sharing, GitHub, Linear and Discord are not supported.

Three optional fields of a `prompt` of the kind `approval` aren't in Orca's contract. Without the first and
the last a permission is answered in Orca, never from Slack:

- `command`: what would run if it is allowed, whole and unchanged. It must be left out when it was cut, or
  when something it doesn't say changes what would happen.
- `cwd`: the folder it would run in. It is shown beside the command.
- `options[].intent`: `allow_once`, `allow_always`, `reject_once` or `reject_always`. Only the options that
  hold once get a button.

## Develop

```sh
npm test
scripts/update-contract.sh v1.4.323
```

The tests run against a stand-in for Slack and one for Orca. `src/contract/` holds protocol schemas copied
from Orca. `test/orca-client.generated.mjs` holds the code Orca's own client reads answers with, and the
tests put every answer through it. The script refreshes both from a release tag; run the tests after it to
see whether that release still fits.

## License

MIT. Code copied from Orca is under Orca's MIT license, in [src/contract/LICENSE](src/contract/LICENSE).
