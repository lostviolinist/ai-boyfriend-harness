#!/usr/bin/env bash
set -euo pipefail

cd /opt/companion/app
test -f compose.yaml
test -f .env
test -r /opt/companion/secrets/database_url
test -r /opt/companion/secrets/master_key

docker compose pull companion
docker compose run --rm companion node dist/server/cli/migrate.js
docker compose up -d --remove-orphans companion
docker compose ps
