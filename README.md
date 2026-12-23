# orca-connector

A small server that [Orca](https://github.com/stablyai/orca) can use in place of its hosted connector
service, so messages for your bots go through a machine you run.

> **Unofficial.** This project is not made or supported by the makers of Orca. It speaks Orca's internal
> connector protocol, which can change in any release. It is written against Orca v1.4.321.

> **Slack does not work yet.** This is the first stage: the part that talks to Orca. Test commands stand
> in for Slack. They wake a bot, press its buttons and show its replies.

Orca itself has no setting for another connector server. You need a build of Orca that sends its
connector requests to an address of your choice, with a token issued here. This repository doesn't
include one.

## Run it

Needs Node.js 24. It uses one process and one SQLite file, and nothing compiles native code.

```sh
npm ci
npm run build
alias orca-connector="node --disable-warning=ExperimentalWarning $PWD/dist/src/cli/main.js"

orca-connector token issue desk                                   # prints the token once
orca-connector bot add <bot id> --computer desk --owner U0OWNER   # ids: orca bot list --json
orca-connector serve
```

Every command uses `orca-connector.db` in the current directory. Choose another file with `--db` or
`ORCA_CONNECTOR_DB`. Commands work while the server runs.

Then, in Orca:

1. Point it at `http://127.0.0.1:8787` with the token.
2. Open the bot, choose Connect Slack, and press **Update in Slack**. A page from this server opens and
   says the bot is connected. Orca starts asking for messages only after this step.

Until Slack works, `U0OWNER` and every workspace, app and channel id are made up. Any id shaped like a
Slack user id will do.

To run it on a small Linux machine, build elsewhere and copy one file; the server needs about 80 MB:

```sh
npm ci && npm run build && npm pack                                   # on the build machine
npm install --prefix ~/orca-connector --omit=dev ./orca-connector-0.1.0.tgz
~/orca-connector/node_modules/.bin/orca-connector serve
```

## Talk to a bot

```sh
orca-connector send <bot id> --as U0OWNER "Why does the deploy fail?"
orca-connector show <bot id>                                        # deliveries, prompts, replies
orca-connector send <bot id> --as U0OWNER --conversation <conversation> "Fix it"
orca-connector answer <conversation> --as U0OWNER --option <option id>
orca-connector stop <conversation> --as U0OWNER
```

## Who can wake a bot

A bot can run commands on its computer, and Orca trusts this server to decide who may ask it.

- Only the owner given to `bot add` may ask, answer or stop a bot.
- The people Orca lists under the bot's "Who can ask" may too. Orca sends that list; this server only
  reads it. Someone taken off it also loses the messages that are still waiting.
- A bot belongs to one computer. Another computer's token can't reach it.
- Running `bot add` again changes a bot's owner or computer, and takes back every message still waiting.

The commands above are for whoever runs the server: `--as` says who is asking, and nothing proves it.

## Security

- Each computer has its own token. The database keeps only its SHA-256 hash. `token revoke` takes effect
  at once.
- The server listens on 127.0.0.1 and has no TLS. To reach it from another computer, put an HTTPS proxy
  in front, such as `caddy reverse-proxy --from connector.example.net --to 127.0.0.1:8787`, and start the
  server with `--public-url https://connector.example.net`. The proxy must allow a response to stay
  silent for 60 seconds, and request bodies of 4 MB.
- Logs hold ids and outcomes, never tokens or message text.
- The database does hold message text, and nothing is deleted from it yet. Every command makes it
  readable only by the user who runs it.

## What works

| Orca calls | Answer |
| --- | --- |
| `PUT hello`, `POST poll`, `acks`, `events`, `replies` | The full delivery loop: `start`, `send`, `answer`, `cancel` |
| `GET`, `DELETE …/slack`, `POST …/slack/apps` | Connects a bot to a made-up Slack app |
| `POST actions` | Refuses every action; Orca isn't offered it |
| `GET access-requests`, `GET …/slack/members`, `PUT …/avatar` | Empty lists, and an avatar that is ignored |
| Anything else | A bare 404, which Orca reads as "not available" |

The hello announces `threads.owner`, `answers.long` and `replies.outbox`. Orca turns down anything else
by itself. Automation triggers, webhooks, bot sharing, GitHub, Linear and Discord are not supported.

## Develop

```sh
npm test
scripts/update-contract.sh v1.4.321
```

`src/contract/` holds protocol schemas copied from Orca. `test/orca-client.generated.mjs` holds the code
Orca's own client reads answers with, and the tests put every answer through it. The script refreshes
both from a release tag; run the tests after it to see whether that release still fits.

## License

MIT. Code copied from Orca is under Orca's MIT license, in [src/contract/LICENSE](src/contract/LICENSE).
