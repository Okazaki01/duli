#!/bin/sh
set -eu
cd "$(dirname "$0")"
umask 077
key=/etc/duli-control-admin/knowledge-client.key
account_dir=/home/data/duli/deploy/account
if [ ! -s "$key" ]; then
    openssl rand -hex 32 >"$key"
    chown root:duli-control-ops "$key"
    chmod 0440 "$key"
fi
python3 -B - "$key" <<'PY'
from pathlib import Path
import sys
origin = 'https://api.duli-ai.cn/admin/knowledge-auth'
settings = {
    'DISABLE_REGISTRATION': 'true',
    'APP_EXTERNAL_URL': 'https://kb.duli-ai.cn',
    'OIDC_AUTH_ENABLE': 'true',
    'OIDC_AUTH_PROVIDER_DISPLAY_NAME': 'DULI',
    'OIDC_AUTH_CLIENT_ID': 'duli-weknora',
    'OIDC_AUTH_CLIENT_SECRET': Path(sys.argv[1]).read_text().strip(),
    'OIDC_AUTH_AUTHORIZATION_ENDPOINT': origin + '/authorize',
    'OIDC_AUTH_TOKEN_ENDPOINT': origin + '/token',
    'OIDC_AUTH_USER_INFO_ENDPOINT': origin + '/userinfo',
}
path = Path('.env')
lines = [line for line in path.read_text().splitlines() if line.split('=', 1)[0] not in settings]
lines.extend(key + '=' + value for key, value in settings.items())
path.write_text('\n'.join(lines) + '\n')
PY

install -m 0644 admin-console/admin_console.py admin-console/knowledge_signin.py \
    admin-console/app.js admin-console/index.html admin-console/style.css /opt/duli-control-admin/
cat >/etc/systemd/system/duli-control-admin.service.d/knowledge.conf <<EOF
[Service]
Environment=DULI_KNOWLEDGE_SSO_KEY_FILE=$key
EOF
systemctl daemon-reload
systemctl restart duli-control-admin
sh compose.sh up -d --no-build --wait --wait-timeout 100 app frontend

install -m 0644 kb.site "$account_dir/routes/kb.site"
cat Caddyfile >"$account_dir/Caddyfile"
cd "$account_dir"
sh compose.sh exec -T edge caddy validate --config /etc/caddy/Caddyfile
sh compose.sh exec -T edge caddy reload --config /etc/caddy/Caddyfile
