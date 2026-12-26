# orca-connector

A small server that [Orca](https://github.com/stablyai/orca) can use in place of its hosted connector
service, so messages for your bots go through a machine you run. It connects bots to Slack.

> **Unofficial.** This project is not made or supported by the makers of Orca or Slack. It speaks Orca's
> internal connector protocol, which can change in any release. It is written against Orca v1.4.322
> and also works with v1.4.321.

> **Early.** Mentions, threads, direct messages, answers, and buttons for questions and Stop work. Files,
> `orca slack` commands and Slack automations don't work yet.

Orca itself has no setting for another connector server. You need a build of Orca that sends its
connector requests to an address of your choice, with a token issued here, such as
[helldweller/orca](https://github.com/helldweller/orca), an unofficial fork based on Orca v1.4.322.

## Run it

Needs Node.js 24. It uses one process and one SQLite file, and nothing compiles native code.

```sh
npm ci
npm run build
alias orca-connector="node --disable-warning=ExperimentalWarning $PWD/dist/src/cli/main.js"

orca-connector token issue desk                                          # prints the token once
orca-connector bot add <bot id> --computer desk --owner <your Slack id>  # bot ids: orca bot list --json
```

Every command uses `orca-connector.db` in the current directory. Choose another file with `--db` or
`ORCA_CONNECTOR_DB`. Commands work while the server runs.

To run it on a small Linux machine, build elsewhere and copy one file; the server needs about 120 MB:

```sh
npm ci && npm run build && npm pack                                   # on the build machine
npm install --prefix ~/orca-connector --omit=dev ./orca-connector-0.1.0.tgz
~/orca-connector/node_modules/.bin/orca-connector serve
```

### Keep it away from the agents

An agent runs commands. One that runs as the same user as this server, or in the same container, can read
the Slack tokens and the database, and can lift every limit below with one command. A message written to
trick it is enough. So:

- Run this server as its own user, in its own container, or on another machine. Orca reaches it by its
  address, and needs nothing else of it.
- Share no directory between the two that either can write to, and run no script from one as root.
- Let it out only to `slack.com` and `*.slack.com` on port 443, if you can. It calls nothing else.

## Connect a bot to Slack

Each bot needs its own Slack app.

1. At [api.slack.com/apps](https://api.slack.com/apps), choose Create New App, From a manifest, and paste
   [slack-manifest.yaml](slack-manifest.yaml). Change the two names.
2. Install the app in your workspace. Copy the **Bot User OAuth Token** (`xoxb-…`) from OAuth &
   Permissions.
3. Under Basic Information, App-Level Tokens, make a token with the `connections:write` scope (`xapp-…`).
4. Put both tokens in a file, in any order, and give them to the server. Never put them on the command
   line, where other programs can read them.

   ```sh
   orca-connector slack add <bot id> --tokens tokens.txt --channel C0123ABCD
   rm tokens.txt
   orca-connector serve
   ```

   Without `--tokens` the command reads standard input. It checks that both tokens belong to one app and
   that the bot's owner is a full member of the workspace. It prints the workspace's id. It refuses a
   channel the bot couldn't work in, and says why: a permission is missing, or the channel is shared with
   another company. For a private channel the bot isn't in yet it only warns, since Slack hides it.
5. Point Orca at `http://127.0.0.1:8787` with the token from `token issue`. Open the bot, choose Connect
   Slack, and press **Update in Slack**. A page from this server opens and says the bot is connected. Orca
   starts asking for messages only after this step.
6. Invite the bot to its channel: `/invite @My Orca bot`.

Restart the server after `slack add` or `slack remove`. If you made the app before there were buttons, turn
on Interactivity & Shortcuts in its settings; it needs no address and no new token.

| Permission | What it is for |
| --- | --- |
| `app_mentions:read` | Hearing `@bot` in a channel |
| `chat:write` | Answering, the "Working on it" message, private notes |
| `reactions:write` | 👀 on a message being worked on, ✅ once it is answered |
| `users:read` | Telling full members from guests, bots and people of other companies |
| `groups:history`, `groups:read` | Private channels: going on in a thread without a mention, reading what was said in it before, and checking before each answer that the channel isn't shared with another company and who is in it |
| `channels:history`, `channels:read` | The same in public channels. Without them the bot doesn't work there |
| `im:history` | Direct messages |
| `im:read` (not in the manifest) | Optional: finding [what was missed](#after-a-stop) from someone who had never written to the bot directly |

Slack sends an app every message of the channels it is in. Of those that aren't for the bot this
server keeps only the channel and the time, for 7 days, so that it doesn't take them for missed ones later.

If the bot stays silent, look in the server's log for `slack-error`. With the code `missing_scope`, `needed`
names the permission to add. Install the app again after adding it.

## In Slack

- Mention the bot to start. It answers in the thread, and goes on there without another mention. Direct
  messages need none.
- In a thread, the agent is also given what was said before, marked by who may ask it and who may not.
- "Working on it…" goes once there is an answer. An ending without one is said in words. Its **Stop** button
  is there once Orca says which turn runs, and stops that one and no later one.
- When the agent asks for permission or a choice, the thread shows the question with a button for each
  option. Once it is answered, in Slack or in Orca, or its turn is over, the buttons go and the message says
  what was chosen and by whom. One that changes, or is asked again in a later turn, gets a new message; the
  buttons of the old one do nothing.
- When Orca restarts while the agent waits for an answer, it doesn't tell this server of the question again.
  The buttons go, and the message says to check in Orca. Once it is answered there, the thread gets the
  agent's answer.
- Words never answer a question the agent waits for. "Yes" in the thread is a message like any other: Orca
  keeps it until the question is closed, then gives it to the agent.
- Some agents ask and go on. Such a question stays open when the turn ends, and the next message to the bot
  in its thread, from anyone who may ask, answers it as a button does. The card says so.
- A permission can be given from Slack only when Orca sends the whole command, in a field that Orca itself
  doesn't have yet (see [What Orca can call](#what-orca-can-call)). Without it the thread only says that the
  agent asks, and the owner answers in Orca. The command stands apart from what the agent says about it, and
  characters that would hide part of it are written out.
- Only "once" and "no" can be chosen from Slack. A lasting permission covers more than the card shows, so it
  is given in Orca.
- A question whose choices look the same, or that is too long to show whole, with what the agent says of it, is
  answered in Orca too.
- An answer or a stop that Orca doesn't take within five minutes of the press does nothing. If nobody can
  tell whether an answer arrived, the card says so.
- A bot's words never notify a whole channel or a user group.

### After a stop

Slack sends no event of what is written while the server is off or its connection is broken. So after each
connection the server reads what it missed, and treats it as if it had just come: the same people may ask, in
the same places, and a thread keeps its order.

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
- A bot belongs to one computer. Another computer's token can't reach it.
- Running `bot add` again changes a bot's owner or computer, and takes back every message still waiting.

Everyone in a channel can read the answers. In a thread the bot takes part in, each message of someone who
may ask is a request to it, also one meant for somebody else.

## Security

- Each computer has its own token. The database keeps only its SHA-256 hash. `token revoke` takes effect
  at once.
- Slack tokens are kept in `orca-connector.db.slack.json`, beside the database.
- The server listens on 127.0.0.1 and has no TLS. To reach it from another computer, put an HTTPS proxy
  in front, such as `caddy reverse-proxy --from connector.example.net --to 127.0.0.1:8787`, and start the
  server with `--public-url https://connector.example.net`. The proxy must allow a response to stay
  silent for 60 seconds, and request bodies of 4 MB. Slack needs no way in: the server connects to it.
- Logs hold ids and outcomes, never tokens or message text.
- The database and the token file are readable only by the user who runs the server.
- Messages and answers are deleted after 7 days (`serve --keep-days`). The database is kept under 500 MB
  (`--max-db-mb`) by deleting the oldest that are over sooner.

## Try a bot without Slack

A bot without a Slack app can be talked to from the command line. In Orca, Connect Slack works the same,
with a made-up workspace.

```sh
orca-connector send <bot id> --as U0OWNER "Why does the deploy fail?"
orca-connector show <bot id>                                        # deliveries, prompts, replies
orca-connector send <bot id> --as U0OWNER --conversation <conversation> "Fix it"
orca-connector answer <conversation> --as U0OWNER --option <option id>
orca-connector stop <conversation> --as U0OWNER
```

These commands are for whoever runs the server: `--as` says who is asking, and nothing proves it. Before
you give such a bot a real Slack app, remove the made-up workspace from it in Orca.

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
scripts/update-contract.sh v1.4.322
```

The tests run against a stand-in for Slack and one for Orca. `src/contract/` holds protocol schemas copied
from Orca. `test/orca-client.generated.mjs` holds the code Orca's own client reads answers with, and the
tests put every answer through it. The script refreshes both from a release tag; run the tests after it to
see whether that release still fits.

## License

MIT. Code copied from Orca is under Orca's MIT license, in [src/contract/LICENSE](src/contract/LICENSE).
