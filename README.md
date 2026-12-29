# orca-connector

English · [Русский](README.ru.md)

Self-host the Slack connector for [Orca](https://github.com/stablyai/orca). This unofficial server
receives Slack messages over Socket Mode and delivers them to bots running in
[the Orca fork](https://github.com/helldweller/orca). The fork's v1.4.324 release works with the server.
The internal protocol can change in any Orca release.

## Get your first reply in Slack

You will run a connector, add your Orca bot to a Slack channel and get a reply there. You need Docker
with Compose for the main path, a computer that can run the fork and an Orca bot with a working agent.
You also need a Slack account that can generate an app configuration token and install an app in
your Slack workspace, or an administrator who can approve the installation. You can use the fork
with this connector without an Orca account.

While the custom connector is on, Orca Cloud sign-in, its GitHub, Linear, Discord and webhook
connectors, and account-based phone access are unavailable. Phone notifications from that computer
stop even with a direct connection. If the connector fails, Orca shows the error and does not fall
back to Orca Cloud. Slack approval and Stop buttons require the fork. In-app updates are off and
installing or updating Orca over SSH is unavailable in this build. Existing SSH servers keep
working. Install new fork releases manually as upstream changes are merged.

### 1. Choose where to run the connector

- **Same computer as Orca and your browser.** Follow the Docker steps below. The connector is
  reachable on loopback.
- **Separate computer, or several Orca computers.** Set up an [HTTPS proxy](#reach-it-from-another-computer).
  Orca and your browser must be able to reach it, including through the VPN if it is required.
- **Kubernetes.** Use the [VPN-only deployment](#on-kubernetes).

Anyone with access to the connector's data can read bot messages and, unless you
[encrypt them](#encrypt-the-tokens), Slack tokens. If agents can
read those files or administer Docker on the host, follow [Keep it away from the agents](#keep-it-away-from-the-agents)
before connecting a bot with real Slack credentials.

### 2. Start the server and check it

**On the connector host.** Install Git, curl and Docker with the Compose plugin. Run these commands
in Bash and keep the terminal open for commands that use the `orca-connector` function.

```sh
git clone https://github.com/helldweller/orca-connector.git
cd orca-connector
docker compose up --build --wait
curl -fsS http://127.0.0.1:8787/connected

orca-connector() {
  docker compose exec -T connector orca-connector "$@"
}
```

Compose waits for a healthy container. The HTTP check should return an HTML page titled
**Connected**. At this point you have verified that the server answers. The Slack setup comes later.
For a native installation, use [Without Docker](#without-docker), then continue below.

### 3. Get a computer token

**On the connector host.** In the same terminal, issue a token for the computer that runs the bot
and save it when printed. The example uses `desk` as its name on the server.

```sh
orca-connector token issue desk </dev/null
```

**If someone else runs the connector**, get the server address and a dedicated token from the
operator. If they enabled [GitHub sign-in](#github-sign-in-for-computer-tokens), open
`https://connector.example.com/computers` in your browser, sign in, enter a **Computer name** and
click **Add computer**. Copy the token from the **Computer token** page. Keep it private and use it
on [one computer](#one-token-per-computer).

### 4. Back up your data and install the Orca fork

**On the Orca computer.** Open the [latest fork release](https://github.com/helldweller/orca/releases/latest).
If your Orca is newer than the fork, wait for a matching or newer build. The fork replaces the regular
app and uses the same data folders. Quit Orca before copying existing data. The commands below print
the backup folder so you can find it when switching back. If only one of the source folders exists,
omit the missing one. On a fresh install, skip the backup.

**Linux (Ubuntu or Debian, x64).** Quit using **File › Exit**. Copy your data:

```sh
backup=$(mktemp -d "$HOME/orca-backup.XXXXXXXX") &&
cp -a ~/.config/orca ~/.orca "$backup/" &&
printf '%s\n' "$backup"
```

Download the `amd64-fork.deb` package and `SHA256SUMS`. Run the check and install from the download
folder with just the selected fork package:

```sh
sha256sum --check --ignore-missing SHA256SUMS &&
(sudo dpkg -i orca-ide_*_amd64-fork.deb || sudo apt-get install -f)
```

**macOS (13.4 or later).** Quit Orca and copy your data:

```sh
backup=$(mktemp -d "$HOME/orca-backup.XXXXXXXX") &&
cp -pR "$HOME/Library/Application Support/orca" ~/.orca "$backup/" &&
printf '%s\n' "$backup"
```

Download the Intel (`macos-x64-fork.dmg`) or Apple silicon (`macos-arm64-fork.dmg`) build and
`SHA256SUMS`. From the download folder, verify the disk image:

```sh
shasum -a 256 --ignore-missing -c SHA256SUMS
```

Open the verified image, drag Orca into Applications and choose **Replace** if asked. Open Orca.
For the warning about the unnotarized build, click **Done**, then go to **System Settings ›
Privacy & Security › Security** and use **Open Anyway** as described on the release page. A managed
Mac may block this. Permission and keychain prompts can recur on each update.

In v1.4.324 the Intel app started, but the release's app check stopped at the connector configuration
step. A full minute of uptime and connection to a custom connector server remain unverified there.
On Apple silicon, app launch, signature verification, `orca status`, in-app updates and connection
to a custom connector server remain unverified. On both, the System Settings steps, keychain and
permission prompts, replacing regular Orca and going back are unverified. Windows is untested and
has no package. For other systems, see the fork's [build instructions](https://github.com/helldweller/orca/blob/self-hosted-connectors/docs/development.md).

### 5. Point Orca at your connector

**In Orca on the bot's computer.** Open the fork and make sure bots are enabled and you have a bot.
Go to **Settings › Bots › Your own connector server**, turn it on and enter the server address
(`http://127.0.0.1:8787` for the local Docker setup, or the HTTPS address you set up or received)
and the computer token. Choose **Check** and look for `The server answered and took the token.`
Choose **Save**, then **Restart Orca**. The switch should still be on when Orca reopens. Orca starts
its delivery connection once a bot has Slack.

### 6. Install the Slack app and say hello

1. **In Orca.** Open the bot's Slack connector. Choose **Add to Slack** to open **Connect Slack**,
   then click **Get config token**.
2. **In your browser.** On [Slack's app settings page](https://api.slack.com/apps), find **Your App
   Configuration Tokens**, click **Generate Token** and choose the workspace where the bot will run.
   Copy the **Refresh Token** (`xoxe-…`) and paste it into Orca.
3. **In Orca and your browser.** Click **Create Slack app**, then **Approve in Slack**. Approve with the
   same Slack account you used to generate the token. If Slack requires an administrator's approval,
   get it and return to finish the installation. Your browser returns to the connector with a
   confirmation. See [the return address](#from-orca) if the browser cannot get back.
4. **In Slack.** In a channel, enter `/invite @Researcher` using your bot's Slack name, then send
   `@Researcher Reply with hello`. You can also send the bot a direct message. Look for its reply
   in the channel thread or in the DM.

### 7. Control who can ask and where

**In Orca.** You own the bot you connected. Add people under **Who can ask** in its Slack connector
settings. They can ask in the channels the bot has joined and in DMs, subject to the server's
[access rules](#in-slack). Everyone in a channel can read the bot's replies.

**On the connector host.** To limit a bot to particular channels or DMs, get the bot ID with
`orca-ide bot list --json` on Linux and copy the channel ID in Slack. For example, the following
keeps one channel and DMs. The command prints the new limits and applies them immediately.

```sh
bot_id='your-orca-bot-id'
orca-connector slack limit "$bot_id" --channel C0123ABCD --channel dm
```

### If something goes wrong

| What you see | What to do |
| --- | --- |
| The connector setting is missing | Check that you opened the fork on the computer that hosts the bot. |
| Orca asks for Orca Cloud sign-in during Slack setup | Check that the custom connector is on and restart Orca after saving. |
| The server is unreachable | Try `/connected` at the configured address in your browser. Check the server, address and VPN. |
| Orca refuses the computer token | Check that you pasted the token for this computer. Ask the operator for a replacement or use `/computers` if enabled. |
| Another computer uses the same token | See [One token per computer](#one-token-per-computer). |
| Slack refuses the configuration token | Generate a fresh **Refresh Token** for the correct workspace. A refresh token is exchanged once. |
| Slack waits for an administrator | Ask a workspace administrator to approve the app, then finish the installation. |
| The browser cannot return from Slack | Check the [callback address and network access](#from-orca). |
| Orca shows the bot connected but it stays silent | Check Orca is running, both services can reach the network they need, the bot is in the channel, and the sender and channel are allowed. Check the [server logs](#operate-the-server). If you need a fresh setup, use **Remove from …** in Orca, delete the old app at [api.slack.com/apps](https://api.slack.com/apps) and connect again. |

### Return to regular Orca

**On the Orca computer.** Turn off **Your own connector server** and quit Orca. Install the regular
package for your previous version from [upstream releases](https://github.com/stablyai/orca/releases).
To restore the pre-fork profile, keep Orca closed, move the current data folders aside and copy the
saved folders back to their original locations from step 4. On macOS, the regular app may ask for
keychain access and permissions again. With the switch off, packaged fork builds can also use Orca
Cloud.

## Run it

### With Docker

Run `docker compose` in the checkout from [step 2](#2-start-the-server-and-check-it). In `.env`
next to `compose.yaml`, set `ORCA_CONNECTOR_PORT` to change the host port and
`ORCA_CONNECTOR_PUBLIC_URL` for a proxy.
The named volume at `/data` holds the database and Slack tokens across container replacements.
Docker restarts a running service after a reboot, unless you stopped it.

### Without Docker

Install Node.js 24 and clone the repository as in [step 2](#2-start-the-server-and-check-it).
Start the server in a terminal in the checkout.

```sh
npm ci && npm run build
node --disable-warning=ExperimentalWarning dist/src/cli/main.js serve
```

Look for the `listening` log entry, then run the same HTTP check as in step 2. The server does
not restart automatically. In a second terminal in the checkout, define the CLI.

```sh
orca-connector() {
  node --disable-warning=ExperimentalWarning dist/src/cli/main.js "$@"
}
```

Use the same database path for the server and CLI via `ORCA_CONNECTOR_DB` or `--db`. It defaults to
`orca-connector.db` in the checkout. The server defaults to `127.0.0.1:8787`. Change it with `--port`.

### Reach it from another computer

Keep the published port on loopback. Run an HTTPS proxy, for example
`caddy reverse-proxy --from connector.example.com --to 127.0.0.1:8787`. Set the public URL to
`https://connector.example.com`. With Docker, set `ORCA_CONNECTOR_PUBLIC_URL` and apply it with
`docker compose up --wait`. Without Docker, relaunch `serve` with `--public-url`. Allow 4 MB
requests and at least 60 seconds without a response. From the Orca computer and browser, check that
the proxy serves `/connected`.

### On Kubernetes

[deploy/kubernetes.yaml](deploy/kubernetes.yaml) runs `ghcr.io/helldweller/orca-connector`
(`linux/amd64` and `linux/arm64`) behind ingress-nginx, for use inside your VPN only. You need a CNI that enforces NetworkPolicy and a
`ReadWriteOnce` volume. The included Ingress allows 4 MB requests so Orca's avatar uploads fit. If you
use a different controller or proxy, allow 4 MB requests there too.

Edit these in the file:

- Your domain, in the Ingress and in `--public-url`. Replace `connector.your.domain` in the
  first command below to update both places.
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

After the rollout succeeds, open `/connected` at the Ingress address from inside the VPN.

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

**CLI on Kubernetes.** Define the wrapper below, then follow [step 3](#3-get-a-computer-token).
To revoke a computer's access, use `orca-connector token revoke desk`.

```sh
orca-connector() {
  kubectl -n orca-connector exec -i deploy/orca-connector -c connector -- orca-connector "$@"
}
```

If you connect [by hand](#by-hand), restart with
`kubectl -n orca-connector rollout restart deploy/orca-connector`. Slack needs no inbound
connection. After **Allow** your browser reaches the [callback](#from-orca) through the Ingress.

Whoever can `exec` into the pod or read the volume can read the Slack and GitHub tokens and everyone's
messages. [Encryption](deploy/README.md#encrypt-the-tokens) keeps the tokens, but not the messages, from
those who can only read the volume.

**Update.** [Back up](deploy/README.md) first. A newer version can change the database so that the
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

   With Docker Compose, set `ORCA_CONNECTOR_GITHUB_CLIENT_ID`,
   `ORCA_CONNECTOR_GITHUB_CLIENT_SECRET` and `ORCA_CONNECTOR_GITHUB_ORGS` in `.env` next to
   `compose.yaml`. Set `ORCA_CONNECTOR_PUBLIC_URL` to the origin you used in step 1. Restrict
   access to `.env` and apply the settings from that directory:

   ```sh
   chmod 600 .env
   docker compose up --wait
   ```

3. If an organization restricts OAuth apps, have an owner approve this app in the organization's
   **Settings → Third-party access → OAuth app policy**. Members can request approval from GitHub
   under **Settings → Applications → Authorized OAuth Apps**. The app requests `read:org`.
   [GitHub's OAuth app approval instructions](https://docs.github.com/en/organizations/managing-oauth-access-to-your-organizations-data/approving-oauth-apps-for-your-organization)

Owners and members of any allowed organization can visit `/computers` and manage up to ten computers each,
including entries kept after revocation. Each computer has its own token. On issue or replacement the page
shows it once, along with what to enter in **Settings → Bots → Your own connector server** in Orca.
Replacing or revoking a token disconnects the computer using it. The page shows the last reported
host name when available, last seen time and registered bots. Members can set the Latin display
name of their bots for the next Slack app Orca makes, with the same rules as `slack name`.
Existing Slack apps and bot records stay on the server. An unfinished Slack setup must start
again after replacement, revocation or suspension, because its configuration grant and install
link are tied to the old token.

After revoking a token, use **Delete computer** to free the name and a slot. Deletion also removes
the computer's disconnected bots and their data, including saved ownership. To disconnect a bot
from Slack before deletion, issue a new token, use it in Orca to disconnect the bot, then revoke
the token. An administrator can also run `slack remove <bot-id>` while the computer token is revoked.

An administrator can give a CLI-issued computer to a member with
`orca-connector token assign desk example-user`. The command looks up that exact
login on GitHub and records its numeric account ID immediately. The member sees the computer
after signing in. The existing token works in the meantime, and the first sign-in starts
periodic membership checks. Use `orca-connector token unassign desk` to take an assigned CLI
computer back. It leaves the member's list and membership checks cease to apply to it. Its active
token and connection keep working. If membership checks suspended its token, the command restores
the same token and reports that it is active again. When taking back a computer from someone who
has left, run `token revoke` before `token unassign` so the suspended token stays revoked.
In CLI commands, web-created computers are named `github:<numeric GitHub id>:<computer name>`.
Manage those computers from `/computers`.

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

With GitHub sign-in and `/metrics` enabled, `orca_connector_github_suspension_timestamp_seconds`
reports the earliest confirmation deadline for members with active tokens and a prior confirmation.
The gauge has no labels and is absent when there are no eligible members. A late warning can move
the deadline later. Use `github-token-suspended` in the logs to detect suspensions, since the gauge
drops a member's deadline once their tokens are suspended and cannot predict early suspension after
a `401`.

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
`0600`. Keep both files and backups private. You can [encrypt both](#encrypt-the-tokens).

A few sign-ins from one address can wait for GitHub at once. The server trusts the last address in
`X-Forwarded-For`. Restrict access to the backend port to your trusted reverse proxy. Configure the
proxy to set the header to the actual client's address or to append that address as its final entry.
Without the header, clients behind the same proxy share its connection address. Refused callbacks
from unknown people are counted in a single `github-callbacks-refused` log entry per minute.

Server v0.2.0 can open the same database after a rollback. Active tokens keep working and suspended
tokens stay rejected. Disabling sign-in stops membership checks. To restore suspended tokens, enable
GitHub sign-in and have the owner sign in again. An administrator can permanently revoke a suspended
token with `token revoke`.

If GitHub sign-in is enabled, the server needs outbound HTTPS on port 443 to `github.com` and
`api.github.com`. The user's browser follows the callback to the connector, including over the
VPN. Keep OAuth codes and tokens out of proxy logs by omitting request query strings, cookies,
authorization headers and referrers. See the [Kubernetes secret setup](deploy/README.md#github-sign-in).

## Connect a bot to Slack

For the full setup, start at [Get your first reply in Slack](#get-your-first-reply-in-slack).

### One token per computer

If a second computer uses a token whose computer has connected bots, the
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

In [the guided Slack setup](#6-install-the-slack-app-and-say-hello), the server creates the bot's app
from [slack-manifest.yaml](slack-manifest.yaml) and starts it after approval, without a restart.

The bot's Slack @name uses Latin letters and can include digits. The connector transliterates Cyrillic.
To rename it after installation, open
the app's settings under **Tools & settings → Manage apps** in Slack and edit the [bot user](https://docs.slack.dev/concepts/app-design/#bot-names).
Run `orca-connector slack name <bot-id> Researcher` on the connector host to set the name for the next
Slack app Orca creates for that bot.

**App description.** The bot's profile in Slack shows whose it is and, if your Orca sends it, what it is for:
`Owner: Jane Doe. Reviews pull requests.` The connector writes this right after the install and updates it, also
in apps made earlier, while it has the workspace's configuration token; a description somebody wrote in Slack stays.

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

**The way back from Slack.** By default Slack returns the browser to
`http://localhost:<port>/slack/oauth/callback`, with the port of the public URL. So the browser must run on
the connector host or reach it through a tunnel, for example `ssh -L 8787:127.0.0.1:8787 connector.example.com`.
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
   channel and copy the channel ID.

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

### Metrics

Metrics are off by default and can be enabled with `serve --metrics-port 9464` or
`ORCA_CONNECTOR_METRICS_PORT=9464`, which serves unauthenticated `/metrics` on a separate port at the same bind address.
Each bot with an installed Slack app reports 1 while its socket is alive and 0 otherwise.
The GitHub alert fires when the nearest membership confirmation deadline has been less than three
days away for 15 minutes.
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
      - alert: OrcaConnectorGitHubSuspensionAhead
        expr: >-
          orca_connector_github_suspension_timestamp_seconds - time() < 3 * 24 * 60 * 60
        for: 15m
```

### Encrypt the tokens

Slack tokens, the secrets of unfinished Slack setups and GitHub tokens are in two files next to the
database, `<db>.slack.json` and `<db>.github.json`, which only the server's user may read. Encryption
is off by default. With a key of your own the server keeps both files encrypted with AES-256-GCM, so a
copy of the volume alone holds no usable Slack or GitHub token. Computer tokens are stored only as
hashes either way. **Messages in the database stay readable.**

**Turn it on.** [Back up](#update) first. Then make a key, in the folder with `compose.yaml`:

```sh
printf '\nORCA_CONNECTOR_ENCRYPTION_KEY=%s\n' "$(openssl rand -base64 32)" >> .env &&
chmod 600 .env &&
docker compose up --wait
```

Save a copy of the key, for example in a password manager. Never keep the key or `.env` with the
archives of the volume. The server encrypts the files once, logs `token-file-encrypted` for each, and
logs `token-encryption-on` at every start. Without that line it runs with no key.

- **Without Docker**, run the server as a user that no agent runs as. Keep the key in a private file
  outside the data folder and set `ORCA_CONNECTOR_ENCRYPTION_KEY_FILE` to its path, for `serve` and for
  every command. Other programs inherit a key exported in a shell profile. Restart the server first: one
  that has no key can't read what a command with a key wrote.
- **With Compose**, a key file works too if you mount it into the container.
- **On Kubernetes**, [use a Secret](deploy/README.md#encrypt-the-tokens).

**Change the key.** In `.env`, rename the current variable to `ORCA_CONNECTOR_ENCRYPTION_KEY_PREVIOUS`
and set `ORCA_CONNECTOR_ENCRYPTION_KEY` to a new key. Run `docker compose up --wait`. Once the server is
up, both files are under the new key: delete the `_PREVIOUS` line and run the command again. If anything
interrupts this, start with both keys again. The previous key can be in a file as well, named by
`ORCA_CONNECTOR_ENCRYPTION_KEY_PREVIOUS_FILE`. Backups made before the change still need the old key.

**Turn it off or go back to v0.3.0.** Decrypt the files with the server stopped:

```sh
docker compose stop &&
docker compose run --rm --no-deps connector decrypt
```

Then delete the key from `.env` and run `docker compose up --wait`. To go back, check out `v0.3.0` and
run `docker compose up --build --wait` instead. On an encrypted file v0.3.0 does not start and leaves
it as it is, but calls it damaged and tells you to delete it. **Do not delete it.** Run `decrypt` with
this version.

**If the key is wrong or missing**, the server and the commands that use the files stop, say so and
change nothing. If the key is lost, the tokens are too. Delete both files:

```sh
docker compose stop &&
docker compose run --rm --no-deps --entrypoint rm connector \
  -f /data/orca-connector.db.slack.json /data/orca-connector.db.github.json
```

Set a new key and start the server. In Orca, remove each bot from Slack and connect it again, then
delete its old app at [api.slack.com/apps](https://api.slack.com/apps). With GitHub sign-in, everyone
signs in at `/computers` again within seven days. Computers, bots, owners and messages stay.

**What it does not protect from.** It protects a copy of the volume, not of the whole disk. With Compose
the key is on that disk too, in `.env` and in Docker's own data, so a snapshot of the disk or of the
virtual machine has both. Whoever can use Docker on the host, enter the container or read its variables
has the key and with it the tokens. Whoever can write to the volume can put in an older file, or an open
one, and the server takes it.

Copies made before you turned encryption on still hold the open tokens, and so may freed blocks of the
disk. A new key does not help against those, nor against copies made under a key that leaked. If others
may have one, replace the tokens: connect the bots again, delete their old apps in Slack, and revoke the
GitHub app's access to the accounts.

### Update

The stopped volume's archive contains private Slack tokens and messages. Keep it private. With
[encryption](#encrypt-the-tokens) on, the messages in it stay readable, and the tokens need the key
the server had then.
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
restore. If the archive was made under another [encryption key](#encrypt-the-tokens), put that key in
`.env` first.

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
any WAL and SHM files, and `orca-connector.db.slack.json` and `orca-connector.db.github.json` if
present. Then `git pull --ff-only` and rebuild.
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
ssh -o BatchMode=yes -o ConnectTimeout=5 connector-admin@connector.example.com true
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

- After you mention the bot in a channel, continue in its thread without mentions. DMs need no mention.
  The bot sees thread history with each author's access marked.
- **Stop** targets the displayed turn. Only the owner can use it or answer a question with buttons.
  Slack supports **Allow once** and **Reject** when Orca sends the full command and suitable options.
  Answer in Orca when the card cannot show the full question or command, and give lasting permission there.
- Text waits until a blocking question closes. If the card says the turn can go on, the next message
  from someone who may ask answers the question. Buttons expire when their question closes or changes.
- After reconnecting, the server reads missed messages in the bot's channels, known DMs and threads
  from the last 7 days. Orca gets at most 24 hours of missed messages. Press missed buttons again.
  Look for `slack-caught-up` and `slack-catch-up-limited` in the log.
- For a bot added by hand, enable its **Who can ask** list with
  `orca-connector slack limit "$bot_id" --allow-listed`. The command needs no tokens.
  `--only-owner` limits access to the owner.
  Guests, bots, deactivated accounts and external users are refused. Shared external channels and group
  DMs are refused. `--channel` replaces the whole list, so name every place at once as in
  [step 7](#7-control-who-can-ask-and-where). `--all-channels` restores access in all channels the
  bot has joined and in DMs.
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
- **Who can ask** in Orca finds full members only. In a large workspace the first search may be
  incomplete. Search again to read further.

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

Update `README.md` and `README.ru.md` together.

The server accepts protocol v1 for hello and v1 or v2 for events. It uses the Orca release string
only for logging.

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
