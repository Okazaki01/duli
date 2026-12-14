#!/bin/sh
set -eu
cd "$(dirname "$0")"
exec docker compose -p duli-weknora -f docker-compose.yml -f compose.duli.yaml "$@"
