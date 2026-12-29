#!/usr/bin/env bash
# Runs the Compose service on a volume v0.3.0 left: encrypts its token files with a key from .env, refuses to start
# without it, decrypts them, and goes back to the real v0.3.0 image. The tokens are made up and never reach Slack.
set -euo pipefail
cd "$(dirname "$0")/.."

old=ghcr.io/helldweller/orca-connector:v0.3.0
project="orca-connector-encryption-$$"
volume="${project}_data"
work=$(mktemp -d)
compose() { docker compose -p "$project" --env-file "$work/.env" "$@"; }
cleanup() {
  docker rm -f "$project-old" >/dev/null 2>&1 || true
  compose down --volumes --rmi local >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
fail() {
  echo "FAILED: $1"
  compose logs --tail 20 || true
  exit 1
}
in_volume() { docker run --rm -i -v "$volume:/data" --entrypoint sh "$old" -c "$1"; }
sums() { in_volume 'cd /data && sha256sum orca-connector.db.slack.json orca-connector.db.github.json'; }
old_server() {
  docker rm -f "$project-old" >/dev/null 2>&1 || true
  docker run -d --name "$project-old" -v "$volume:/data" "$old" >/dev/null
  for _ in $(seq 60); do
    if docker logs "$project-old" 2>&1 | grep -q '"listening"'; then return 0; fi
    if [[ $(docker inspect -f '{{.State.Running}}' "$project-old") == false ]]; then return 1; fi
    sleep 0.5
  done
  return 1
}

printf 'ORCA_CONNECTOR_PORT=0\nORCA_CONNECTOR_PUBLIC_URL=http://127.0.0.1:8787\n' > "$work/.env"
compose build --quiet
compose create --quiet-pull >/dev/null 2>&1

echo '== v0.3.0 leaves open token files'
old_server || fail 'v0.3.0 does not start on a new volume'
docker exec "$project-old" orca-connector token issue desk >/dev/null
docker exec -i "$project-old" node --input-type=commonjs - <<'JS'
const { writeFileSync } = require('node:fs')
const { DatabaseSync } = require('node:sqlite')
const db = '/data/orca-connector.db'
// An app that waits for its install: the server keeps it and has nothing to ask Slack with it.
const { epoch } = new DatabaseSync(db).prepare('SELECT coalesce((SELECT epoch FROM computer_token_epochs WHERE computer_id = 1), 0) AS epoch').get()
const app = { id: 'A0EXAMPLE', clientId: '1.2', clientSecret: 'example-client-secret', token: 'xapp-example-token' }
const pending = { computer: 1, epoch, teamId: 'T0EXAMPLE', userId: 'U0OWNER', name: 'Example', redirectUri: 'http://localhost:8787/slack/oauth/callback', app }
writeFileSync(`${db}.slack.json`, `${JSON.stringify({ 'example-bot': { pending } }, null, 2)}\n`, { mode: 0o600 })
writeFileSync(`${db}.github.json`, `${JSON.stringify({ 10: { token: 'gho_example' } })}\n`, { mode: 0o600 })
JS
docker rm -f "$project-old" >/dev/null
open=$(sums)
secrets='xapp-example-token|example-client-secret|gho_example'
[[ $(in_volume "grep -rlE '$secrets' /data | wc -l") -eq 2 ]] || fail 'the example tokens are not there'

echo '== without a key nothing changes'
compose up -d --wait --wait-timeout 60 || fail 'does not start without a key'
[[ $(compose logs) != *encrypt* ]] || fail 'the log mentions encryption without a key'
compose stop
[[ $(sums) == "$open" ]] || fail 'the files changed without a key'

echo '== a key in .env encrypts them'
cp "$work/.env" "$work/without-key"
printf 'ORCA_CONNECTOR_ENCRYPTION_KEY=%s\n' "$(openssl rand -base64 32)" >> "$work/.env"
compose up -d --wait --wait-timeout 60 || fail 'does not start with a key'
[[ $(compose logs) == *'"token-encryption-on"'* ]] || fail 'the log does not say that encryption is on'
in_volume "! grep -rlE '$secrets' /data" || fail 'an open token is left on the volume'
[[ $(in_volume 'stat -c "%a %u" /data/orca-connector.db.*.json | sort -u') == '600 10001' ]] || fail 'the mode is not 600'
compose stop
encrypted=$(sums)

echo '== without the key neither this version nor v0.3.0 starts, or writes'
cp "$work/.env" "$work/with-key"
cp "$work/without-key" "$work/.env"
if refused=$(compose run --rm --no-deps -T connector serve 2>&1); then fail 'it started without the key'; fi
grep -q 'is encrypted and there is no key' <<<"$refused" || fail "$refused"
if old_server; then fail 'v0.3.0 started on encrypted files'; fi
if docker run --rm -v "$volume:/data" "$old" slack remove example-bot 2>/dev/null; then fail 'v0.3.0 changed an encrypted file'; fi
[[ $(sums) == "$encrypted" ]] || fail 'an encrypted file changed'

echo '== decrypt, and back to v0.3.0'
cp "$work/with-key" "$work/.env"
compose run --rm --no-deps -T connector decrypt
[[ $(sums) == "$open" ]] || fail 'decrypt gave other files'
old_server || fail 'v0.3.0 does not start after decrypt'
sleep 2
docker rm -f "$project-old" >/dev/null
[[ $(sums) == "$open" ]] || fail 'v0.3.0 lost tokens'
echo 'passed'
