#!/usr/bin/env bash
set -euo pipefail

cd /opt/companion/app
test -f compose.yaml
test -f .env
test -r /opt/companion/secrets/database_url
test -r /opt/companion/secrets/migration_database_url
test -r /opt/companion/secrets/master_key

docker compose pull companion
docker compose run --rm \
  -e DATABASE_URL_FILE=/run/secrets/migration_database_url \
  companion node dist/server/cli/migrate.js
docker compose up -d --remove-orphans companion
docker compose ps
