#!/bin/sh
set -eu
cd "$(dirname "$0")"
if [ -s admin.env ]; then
    set -- --env-file admin.env -f compose.admin.override.yaml "$@"
fi
if [ -s knowledge.env ]; then
    set -- -f compose.knowledge.yaml "$@"
fi
exec docker compose --env-file compose.env \
    -f compose.account.yaml -f compose.local-postgres.yaml -f compose.migrate.yaml \
    -f compose.hong-kong.yaml --profile pilot --profile database "$@"
