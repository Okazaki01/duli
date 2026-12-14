#!/bin/sh
set -eu
cd "$(dirname "$0")"
umask 077
account_image=${1:?Pass the account image tag containing web administration}

getent group duli-control-ops >/dev/null || groupadd --system duli-control-ops
id duli-admin >/dev/null 2>&1 || useradd --system --user-group --home-dir /nonexistent --shell /usr/sbin/nologin duli-admin
install -d -m 0750 -g duli-control-ops /etc/duli-control-admin
if [ ! -s /etc/duli-control-admin/api.key ]; then
    openssl rand -hex 32 >/etc/duli-control-admin/api.key
    chown root:duli-control-ops /etc/duli-control-admin/api.key
    chmod 0440 /etc/duli-control-admin/api.key
fi
printf 'duli-hk-account\n' >/etc/duli-control-admin/compose-project
admin_gid=$(getent group duli-control-ops | cut -d: -f3)
printf 'DULI_ADMIN_OPS_GID=%s\nDULI_WEB_ADMIN=1\n' "$admin_gid" >admin.env

install -d -m 0755 /opt/duli-control-admin /usr/local/libexec /etc/systemd/system/duli-control-admin.service.d
install -m 0644 admin-console/admin_console.py admin-console/knowledge_signin.py admin-console/index.html admin-console/app.js admin-console/style.css /opt/duli-control-admin/
install -m 0755 admin-console/duli-admin-helper /usr/local/libexec/duli-control-admin-helper
visudo -cf admin-console/duli-control-admin.sudoers
install -m 0440 admin-console/duli-control-admin.sudoers /etc/sudoers.d/duli-control-admin
install -m 0644 admin-console/duli-control-admin.tmpfiles /etc/tmpfiles.d/duli-control-admin.conf
systemd-tmpfiles --create /etc/tmpfiles.d/duli-control-admin.conf
install -m 0644 admin-console/duli-control-admin.service /etc/systemd/system/duli-control-admin.service
printf '[Service]\nEnvironment=DULI_ADMIN_WEB_ORIGIN=https://api.duli-ai.cn\n' \
    >/etc/systemd/system/duli-control-admin.service.d/hong-kong.conf
systemd-analyze verify /etc/systemd/system/duli-control-admin.service

sh bootstrap.sh "$account_image"
PYTHONPATH=/opt/duli-control-admin python3 -B - <<'PY'
from admin_console import APIClient
from pathlib import Path
from uuid import uuid4
api = APIClient()
if not api.request('GET', '/v1/status')['enforced']:
    generation = Path('recovery-control/generation').read_text().strip()
    result = api.request('POST', '/v1/activate', {'generation': generation, 'operationId': str(uuid4())})
    if result.get('enforced') is not True:
        raise SystemExit('CLIENT_ADMIN_CODE_NOT_ENFORCED')
print('CLIENT_ADMIN_CODE_ENFORCED')
PY
systemctl daemon-reload
systemctl enable duli-control-admin.service
systemctl restart duli-control-admin.service
