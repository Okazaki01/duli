#!/bin/sh
# Run inside /home/data/duli/deploy/website as root on the Hong Kong host.
set -eu
cd "$(dirname "$0")"
umask 077
install -d -m 0700 secrets
install -d -o 1000 -g duli-admin -m 2750 /var/lib/duli-feedback-reader
account=/home/data/duli/deploy/account
db() { (cd "$account" && sh compose.sh exec -T database psql -Xq -v ON_ERROR_STOP=1 -U postgres -d cpa_platform); }
for purpose in submit reader; do
    file="secrets/$purpose.pass"
    test -s "$file" || openssl rand -hex 32 > "$file"
    chown 1000:1000 "$file"
    chmod 0400 "$file"
    pass=$(cat "$file")
    case "$pass" in ''|*[!a-f0-9]*) exit 1;; esac
    # Role passwords are generated on the target and never passed as process arguments.
    {
        printf "SELECT 'CREATE ROLE duli_site_%s LOGIN' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname='duli_site_%s')\\gexec\n" "$purpose" "$purpose"
        printf "ALTER ROLE duli_site_%s PASSWORD '%s';\n" "$purpose" "$pass"
    } | db
done
db < schema.sql
docker compose up -d --pull never reader submit static
