#!/bin/sh
set -eu
cd "$(dirname "$0")"
umask 077
account_image=${1:?Pass the locally built account image tag}
pg_image=$(docker image inspect postgres:18 --format '{{index .RepoDigests 0}}')
edge_image=$(docker image inspect caddy:2-alpine --format '{{index .RepoDigests 0}}')
install -d -m 0700 secrets
install -d -m 0755 recovery-control routes

secret() {
    [ -s "secrets/$1" ] || openssl rand -hex 32 >"secrets/$1"
}
for name in postgres-password identity-password app-password worker-password scheduler-password object-key; do
    secret "$name"
done
if [ ! -s recovery-control/generation ]; then
    cat /proc/sys/kernel/random/uuid >recovery-control/generation
    chmod 0444 recovery-control/generation
fi

pg_password=$(cat secrets/postgres-password)
printf 'postgresql://postgres:%s@database:5432/cpa_platform\n' "$pg_password" >secrets/migration-url
chown 1000:1000 secrets/migration-url
cat >secrets/api.env <<EOF
IDENTITY_DATABASE_URL=postgresql://cpa_identity:$(cat secrets/identity-password)@database:5432/cpa_platform
APP_DATABASE_URL=postgresql://cpa_app:$(cat secrets/app-password)@database:5432/cpa_platform
WORKER_DATABASE_URL=postgresql://cpa_worker:$(cat secrets/worker-password)@database:5432/cpa_platform
OBJECT_ENCRYPTION_KEY=$(cat secrets/object-key)
EOF
cat >compose.env <<EOF
DULI_ACCOUNT_IMAGE=$account_image
DULI_PG_IMAGE=$pg_image
DULI_EDGE_IMAGE=$edge_image
DULI_PUBLIC_ORIGIN=https://api.duli-ai.cn
DULI_ACCOUNT_PORT=4317
DULI_TRUSTED_PROXY_IPS=172.30.218.1
DULI_API_ENV_FILE=./secrets/api.env
DULI_MIGRATION_URL_FILE=./secrets/migration-url
DULI_PG_PASSWORD_FILE=./secrets/postgres-password
EOF

sh compose.sh up -d --wait database edge
for role in identity app worker scheduler; do
    role_password=$(cat "secrets/$role-password")
    printf "SELECT format('CREATE ROLE %%I LOGIN PASSWORD %%L','cpa_%s','%s') WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='cpa_%s');\n\\gexec\n" "$role" "$role_password" "$role"
done | sh compose.sh exec -T database psql -X -q -o /dev/null -U postgres -d cpa_platform -v ON_ERROR_STOP=1
sh compose.sh run --rm --no-deps migrate
sh compose.sh up -d --wait api
