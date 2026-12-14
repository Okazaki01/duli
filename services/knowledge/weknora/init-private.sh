#!/bin/sh
set -eu
cd "$(dirname "$0")"
umask 077
if [ ! -f .env ]; then
    cat >.env <<EOF
WEKNORA_VERSION=v0.9.0
GIN_MODE=release
LOG_LEVEL=info
DB_DRIVER=postgres
DB_HOST=postgres
DB_USER=postgres
DB_NAME=weknora
DB_PASSWORD=$(openssl rand -hex 32)
REDIS_PASSWORD=$(openssl rand -hex 32)
JWT_SECRET=$(openssl rand -hex 32)
SYSTEM_AES_KEY=$(openssl rand -hex 32)
STORAGE_TYPE=local
RETRIEVE_DRIVER=postgres
WEKNORA_SANDBOX_DOCKER_ENABLED=false
DISABLE_REGISTRATION=false
WEKNORA_BOOTSTRAP_SYSTEM_ADMIN_EMAIL=knowledge-admin@duli.invalid
SSRF_WHITELIST_EXTRA=duli-embedding
EOF
fi
docker network inspect duli-knowledge-api >/dev/null 2>&1 || docker network create --internal duli-knowledge-api >/dev/null
sh compose.sh config -q
sh compose.sh up -d --no-build --wait --wait-timeout 180 postgres redis docreader app frontend
