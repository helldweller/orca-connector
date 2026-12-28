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

### On Kubernetes

[deploy/kubernetes.yaml](deploy/kubernetes.yaml) runs `ghcr.io/helldweller/orca-connector`
(`linux/amd64` and `linux/arm64`) behind ingress-nginx, for use inside your VPN only. You need a CNI that enforces NetworkPolicy and a
`ReadWriteOnce` volume. The included Ingress allows 4 MB requests so Orca's avatar uploads fit. If you
use a different controller or proxy, allow 4 MB requests there too.

Edit these in the file:

- `connector.example.com`: your domain, in the Ingress and in `--public-url`.
- `ingressClassName`, and the controller's namespace in the NetworkPolicy if it is not
  `ingress-nginx`.
- `whitelist-source-range`: your VPN subnets.

```sh
sed -i 's/connector\.example\.com/connector.your.domain/g' deploy/kubernetes.yaml
kubectl create namespace orca-connector
kubectl -n orca-connector create secret tls orca-connector-tls --cert=fullchain.pem --key=privkey.pem
kubectl -n orca-connector apply -f deploy/kubernetes.yaml
kubectl -n orca-connector rollout status deploy/orca-connector
```

**VPN only.** As shipped, the list holds only `192.0.2.0/32`, which nobody has, so everyone gets 403.
Keep it and add your subnets: `"192.0.2.0/32,10.8.0.0/16"`.

**An empty or removed list lets everyone in.** Check from outside the VPN that the server does not
answer.

The list works only if the controller sees the client's real address. Behind a load balancer or NAT
you may need `externalTrafficPolicy: Local`, the PROXY protocol or forwarded headers trusted from the
balancer alone. Otherwise listing the balancer's address lets everyone in. If you enable controller
access logs, omit query strings and referrers so they cannot record OAuth callback codes.

Instead of subnets you can use an Ingress class that only the VPN reaches: set it in
`ingressClassName`, and with ingress-nginx put `0.0.0.0/0` in the list. Other controllers ignore the
list, so use them only this way. ingress-nginx itself is no longer maintained since March 2026.

**Certificate.** Put a ready certificate in the secret and renew it before it expires. Let's Encrypt
cannot reach a server inside a VPN, so use the DNS-01 challenge. With your own CA, every user's
computer must trust it, for Orca's desktop app and for the browser. On Linux Orca reads
`~/.pki/nssdb`: `certutil -d sql:$HOME/.pki/nssdb -A -t C,, -n my-ca -i ca.crt`.

**Colleagues.** Members can get their own computer tokens with [GitHub sign-in](#github-sign-in-for-computer-tokens).
You can also issue a token for each computer yourself. A token works on [one computer](#one-token-per-computer).

```sh
orca-connector() {
  kubectl -n orca-connector exec -i deploy/orca-connector -c connector -- orca-connector "$@"
}
orca-connector token issue anna </dev/null
```

Revoke it when they leave.

```sh
orca-connector token revoke anna
```

Then follow [Connect a bot to Slack](#connect-a-bot-to-slack). If you connect **By hand**, restart
with `kubectl -n orca-connector rollout restart deploy/orca-connector`. Slack needs no inbound
connection: events arrive over Socket Mode, and after **Allow** your own browser opens
`https://connector.your.domain/slack/oauth/callback`.

Whoever can `exec` into the pod or read the volume can read the Slack and GitHub tokens and everyone's
messages.

**Update.** [Back up](deploy/README.md) first: a newer version can change the database so that the
older one refuses it. `latest` is the newest release, and
`kubectl -n orca-connector rollout restart deploy/orca-connector` pulls it. To pin a release, put its
tag, such as `v0.1.0`, in both `image:` lines and apply the file again.
[Releases](https://github.com/helldweller/orca-connector/releases) say what changed.

## GitHub sign-in for computer tokens

GitHub sign-in is optional. With no GitHub settings, `/computers` and `/github/oauth/callback` return
404. CLI-issued tokens still work.

1. In GitHub, go to **Settings → Developer settings → OAuth Apps → New OAuth App**. For the homepage
   use `https://connector.example.com/computers` and for the authorization callback use
   `https://connector.example.com/github/oauth/callback`. Replace the origin with your connector's
   `--public-url`. Use HTTPS, or an `http://localhost` origin for local testing.
2. Set the client ID with `--github-client-id` or `ORCA_CONNECTOR_GITHUB_CLIENT_ID`. Set the client
   secret with `ORCA_CONNECTOR_GITHUB_CLIENT_SECRET` or set `ORCA_CONNECTOR_GITHUB_CLIENT_SECRET_FILE`
   to a private file containing it. Set one or more allowed organizations with repeated `--github-org`
   flags or a comma-separated `ORCA_CONNECTOR_GITHUB_ORGS`, such as `example-org,example-other`.
   The command-line flags take precedence over their environment equivalents. A partial GitHub
   configuration stops startup.
3. If an organization restricts OAuth apps, have an owner approve this app in the organization's
   **Settings → Third-party access → OAuth app policy**. Members can request approval from GitHub
   under **Settings → Applications → Authorized OAuth Apps**. The app requests `read:org`.
   [GitHub's OAuth app approval instructions](https://docs.github.com/en/organizations/managing-oauth-access-to-your-organizations-data/approving-oauth-apps-for-your-organization)

Owners and members of any allowed organization can visit `/computers` and manage up to ten computers each,
including revoked entries. Each computer has its own token. On issue or replacement the page
shows it once, along with what to enter in **Settings → Bots → Your own connector server** in Orca.
Replacing or revoking a token disconnects the computer using it. The page shows the last reported
host name when available, last seen time and registered bots. Members can set the Latin display
name of their bots for the next Slack app Orca makes, with the same rules as `slack name`.
Existing Slack apps and bot records stay on the server. An unfinished Slack setup must start
again after replacement, revocation or suspension, because its configuration grant and install
link are tied to the old token.

An administrator can give a CLI-issued computer to a member with
`orca-connector token assign existing-computer example-user`. The command looks up that exact
login on GitHub and records its numeric account ID immediately. The member sees the computer
after signing in. The existing token works in the meantime, and the first sign-in starts
periodic membership checks. Only administrators can assign CLI computers. In CLI commands,
web-created computers are named `github:<numeric GitHub id>:<computer name>`.

**People who leave.** The server checks membership at sign-in and about daily thereafter. One allowed
organization can confirm the person as an active owner or member. If every allowed organization clearly
denies membership, the person's browser sessions end and their computer tokens are suspended. Orca
stops receiving deliveries for those bots. Signing in again as an active member restores the suspended
tokens.

**When GitHub gives no clear answer**, such as after a network error, a rate limit or an organization's
app access restriction, the server logs it and retries every hour. An unclear answer from any allowed
organization counts if none confirms the person. The server suspends access after seven days from the
last confirmation, with a `github-suspension-ahead` warning in the log at least a day before suspension.
Signing in as an active member brings the person's computers back. The limit also covers failures
a former member can cause, for example by using up their GitHub rate limit.

**When GitHub no longer accepts a person's authorization** (`401` from the account or membership
endpoint, or a rejected refresh token), the server retries after an hour. A repeat refusal suspends
the person's tokens early only when another person's membership is confirmed in the same pass.
Without that confirmation, the seven-day limit applies. If several people are refused in the same
pass, the server logs `github-app-unauthorized` and applies the same limit to them. The limit also
applies when GitHub refreshed a token but the response was lost.

**When the organization changes.** The server remembers the numeric ID of each organization when its
first member signs in, since a name can pass to someone else after a rename or deletion. A mismatched
ID blocks sign-in through that name and counts as an unconfirmed membership. The same seven-day
limit applies. The warning records the organization name, both IDs and the `orca-connector org accept`
command. If you renamed your organization, put its new name in the settings and restart the server.
To accept the organization that now has the name, verify its identity and run
`orca-connector org accept <organization>`. The command looks up and prints its public ID and also
works before the first sign-in. An organization name that no longer exists also leaves membership
unconfirmed.

GitHub access and refresh tokens are kept in `<db>.github.json` next to `<db>.slack.json`, with mode
`0600`. Keep both files and backups private.

A few sign-ins from one address can wait for GitHub at once. The server trusts the last address in
`X-Forwarded-For`. Restrict access to the backend port to your trusted reverse proxy. Configure the
proxy to set the header to the actual client's address or to append that address as its final entry.
Without the header, clients behind the same proxy share its connection address. Refused callbacks
from unknown people are counted in a single `github-callbacks-refused` log entry per minute.

The previous server version without GitHub sign-in can open the same database. On rollback, active tokens keep
working and suspended tokens stay rejected. A rollback or disabling sign-in stops membership
checks. To restore suspended tokens, run this version with GitHub sign-in enabled and have the
owner sign in again. An administrator can permanently revoke a suspended token with this
version's `token revoke`.

If GitHub sign-in is enabled, the server needs outbound HTTPS on port 443 to `github.com` and
`api.github.com`. The user's browser follows the callback to the connector, including over the
VPN. Keep OAuth codes and tokens out of proxy logs by omitting request query strings, cookies,
authorization headers and referrers. See the [Kubernetes secret setup](deploy/README.md#github-sign-in).

## Connect a bot to Slack

First connect the Orca computer that hosts the bot. Issue its token and save it when printed.

```sh
orca-connector token issue desk </dev/null
```

In Orca under **Settings → Bots → Your own connector server** for that computer, enable the server, enter
its URL and the token, save and restart Orca.

### One token per computer

Issue a token for every computer. If a second computer uses a token whose computer has connected bots, the
server refuses it, also while the first one is off. The first keeps working. The second shows why under
**Your own connector server** and when you connect a bot to Slack, and the server logs `token-in-use` with
both computers' names. **Check** tests only the address and the token, so it still says
that the server took the token.

Restarting, updating or renaming a computer changes nothing. If you reinstalled Orca and its bots are gone,
the same computer gets in again under its old name after at most 3 minutes.

To put another computer in the place of the first one, replace the token and enter the new one there:

```sh
orca-connector token revoke desk
orca-connector token issue desk </dev/null
```

This disconnects the first computer. Its bots, their owners and their Slack apps stay on record under `desk`
and work again on a computer that has the same bots. Give another person a token under a new name: under the
old one they also get the bots of whoever had it before.

### From Orca

1. Open the bot in Orca and choose **Connect Slack**. On [api.slack.com/apps](https://api.slack.com/apps),
   under **Your App Configuration Tokens**, generate a token for your workspace. Paste its refresh token
   (`xoxe-…`) in Orca and press **Create Slack app**. The server makes the bot's Slack app from
   [slack-manifest.yaml](slack-manifest.yaml).
2. Approve the app in Slack with the account whose token you pasted. That account owns the bot. The
   browser comes back to the connector server, and the bot starts without a restart.
3. Invite the bot to a channel (`/invite @Your bot`) or send it a direct message.

The bot's Slack @name uses Latin letters and can include digits. To rename it after installation, open
the app's settings under **Tools & settings → Manage apps** in Slack and edit the [bot user](https://docs.slack.dev/concepts/app-design/#bot-names).
Run `orca-connector slack name <bot-id> Researcher` on the connector host to set the name for the next
Slack app Orca creates for that bot.

**App icon.** Orca sends the bot's uploaded picture or drawn mascot, and the connector sets it as the
Slack app icon in the background with the workspace's configuration token. The connector keeps each bot's
last picture in memory. A bot you disconnect from Slack and connect again gets a new app, and that app
gets the same picture.

If Slack limits the call or fails for a moment, the connector tries up to three times. If the icon still
isn't set, or Slack refuses it, the bot stays connected and the picture waits for the next token. To send
it then, or when the token has expired, use **Settings → Bots → Slack workspaces → Reconnect** and paste a
fresh refresh token. The request to renew the token must come from the same Orca computer that hosts the
bot. Orca's workspace settings can send through the first available computer with bots enabled on the
account and give preference to the desktop's own computer. If several computers share the account, use
Orca's settings on the bot's computer when possible.

A restart of the connector loses the pictures and the token. Icons already set in Slack stay. If a picture
was still waiting, renew the token, then restart Orca or change the bot's avatar to send the picture again.
Do the same if a bot you connect again after the restart has no icon.

**Whose bot it is.** A bot keeps its owner and workspace, also after it is removed from Slack. Only that
person can connect it again, in that workspace. Once a computer has a bot with an owner, new bots there can
be connected only by someone who already owns one of its bots. Anyone else is refused before an app is made.
To allow another person or workspace, the server operator names the person's Slack member ID:

```sh
orca-connector bot add 'the-bot-id' --computer desk --owner 'U0OWNER'
```

You and the people under **Who can ask** can use the bot in every channel it was invited to and in direct
messages. `orca-connector slack limit` narrows that at once.

**The way back from Slack.** By default Slack returns the browser to
`http://localhost:<port>/slack/oauth/callback`, with the port of the public URL. So the browser must run on
the connector host or reach it through a tunnel, for example `ssh -L 8787:127.0.0.1:8787 connector-host`.
With an `https://` public URL Slack returns to that address instead. Slack's
[PKCE page](https://docs.slack.dev/authentication/using-pkce) allows `http://localhost` and its
[install page](https://docs.slack.dev/authentication/installing-with-oauth) asks for HTTPS. If Orca or
Slack's own page rejects the return address, set an HTTPS public URL, restart the server and connect again.

**If it stops halfway.** Choose **Connect Slack** again. The server keeps the app it already made and gives
a new link. A link works once, for 30 minutes. The configuration token is kept only in memory, for up to 12
hours, so Orca may ask for a new one after a restart. If you deleted the app in Slack before installing it,
remove the bot from Slack in Orca first.

Removing the bot from Slack in Orca deletes its tokens and limits here and disconnects it at once, also for
a bot connected by hand. The app stays in Slack until you delete it on api.slack.com/apps.

### By hand

1. Find the bot's ID with `orca-ide bot list --json` on Linux. In Slack, find your own ID under
   **Copy member ID** in your profile. Substitute both below.

   ```sh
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

4. Open the bot in Orca, choose **Connect Slack** and press **Update in Slack**. The browser confirms the
   connection.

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

Follow **By hand** with `U0OWNER` in step 1 and `--test` at the end of `bot add`, skip steps 2 and 3, then do step 4 with the test workspace.

```sh
orca-connector send "$bot_id" --as U0OWNER "Reply with hello"
orca-connector show "$bot_id"
```

When switching to Slack, disconnect the test workspace in Orca and repeat `bot add` without `--test` and
with your real Slack member ID as `--owner`. Then choose **Connect Slack**, or create and connect the app by hand. Only the server operator
can use the local test commands, which trust the supplied `--as` ID.

## Operate the server

Follow `docker compose logs -f connector`, or read the native server's terminal. If `slack-error`
reports `missing_scope`, add the scope named in `needed` and reinstall the Slack app.

### Slack connection metrics

Metrics are off by default and can be enabled with `serve --metrics-port 9464` or
`ORCA_CONNECTOR_METRICS_PORT=9464`, which serves unauthenticated `/metrics` on a separate port at the same bind address.
Each bot with an installed Slack app reports 1 while its socket is alive and 0 otherwise.
To allow scraping on Kubernetes, follow the [deployment guide](deploy/README.md#scrape-metrics-on-kubernetes).

```yaml
groups:
  - name: orca-connector
    rules:
      - alert: OrcaConnectorSlackConnectionUnavailable
        expr: >-
          orca_connector_slack_connected == 0
          or up{job="orca-connector"} == 0
          or absent(up{job="orca-connector"})
        for: 5m
```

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
command. A fork build that binds the approval button to the command rejects the substituted approval.
Its holder can also add a full member of the bot's workspace to the people who may ask, unless
`--only-owner` is set, and remove a bot from Slack. They can't become the owner of a bot that has one.
**On a computer where no bot has an owner yet, the first person to connect one with the token becomes the
owner.** To settle that beforehand, run `bot add` with the right owner before you hand the token out.
Protect the token as a credential that can authorize command execution.
The token grants no direct access to other computers' bots, Slack credentials or the admin CLI. If it
leaks, run `token revoke`, issue a replacement and update Orca.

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
- The owner can ask. So can the people listed in Orca, unless the bot was added by hand: then use
  `--allow-listed` to include them. `--only-owner` refuses everyone but the owner.
  Guests, bots, deactivated accounts and external users are refused. Shared external channels and group
  DMs are refused. `slack limit` changes these limits without a restart. `--channel` replaces the whole
  list, so name every place at once: `--channel C0123ABCD --channel dm` keeps the channel and DMs.
- Logs hold IDs and outcomes, and computers' names when two use one token. Messages and replies are
  kept for 7 days (`--keep-days`) and old data is pruned to stay within the database budget
  (`--max-db-mb`, default 500).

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
  workspace the first search may be incomplete. Search again to read further. For a bot added by hand the
  list has no effect until `orca-connector slack limit "$bot_id" --allow-listed`, which needs no tokens and
  no restart.

## Releases

Images are at `ghcr.io/helldweller/orca-connector`, for `linux/amd64` and `linux/arm64`.
[The releases page](https://github.com/helldweller/orca-connector/releases) says what changed.

- `v0.1.0`: that release.
- `latest`: the newest release.
- `master` and a commit SHA: builds of the default branch, not releases.

To release, set the version in `package.json` and `package-lock.json`
(`npm version 0.2.0 --no-git-tag-version`), merge that, then run
`gh release create v0.2.0 --target master --generate-notes`. The image appears when the Image
workflow ends. If the tag and the version differ, nothing is published: delete the release with
`gh release delete v0.2.0 --cleanup-tag` and create it again.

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
