#!/bin/sh
set -eu
test "$(id -u)" = 0
role="$1"
case "$role" in witness|anchor) ;; *) exit 64;; esac
stage=/root/duli-r2-stage
test -d "$stage"
test -f "$stage/node-linux.tar.xz"
test "$(sha256sum "$stage/node-linux.tar.xz" | cut -d' ' -f1)" = d804845d34eddc21dc1092b519d643ef40b1f58ec5dec5c22b1f4bd8fabde6c9
mkdir -p /opt/duli-node /opt/duli-irw /etc/duli-irw /var/lib/duli-irw /var/lib/duli-irw-archives
tar -xf "$stage/node-linux.tar.xz" -C /opt/duli-node --strip-components=1 --no-same-owner
cp -R "$stage/code/." /opt/duli-irw/
chown -R root:root /opt/duli-node /opt/duli-irw
find /opt/duli-irw -type d -exec chmod 755 {} +
find /opt/duli-irw -type f -exec chmod 444 {} +
chmod 755 /opt/duli-node/bin/node
roles=anchor
if [ "$role" = witness ];then roles='witness target';fi
for service in $roles;do
 user="irw-$service"
 if ! id "$user" >/dev/null 2>&1;then useradd --system --home-dir "/var/lib/duli-irw/$service" --shell /usr/sbin/nologin "$user";fi
 test "$(getent passwd "$user" | cut -d: -f7)" = /usr/sbin/nologin
 passwd -l "$user" >/dev/null 2>&1
 install -d -o root -g "$user" -m 750 "/etc/duli-irw/$service"
 install -d -o "$user" -g "$user" -m 700 "/var/lib/duli-irw/$service"
 test -d "$stage/$service"
 for path in "$stage/$service/"*;do test -f "$path";install -o root -g "$user" -m 440 "$path" "/etc/duli-irw/$service/$(basename "$path")";done
 if [ "$service" = target ];then entry=effect-target.mjs;else entry=server.mjs;fi
 initialize=''
 if [ "$service" != target ] && [ ! -f "/var/lib/duli-irw/$service/security.sqlite" ];then initialize=' --initialize-new';fi
 cat >"/etc/systemd/system/duli-irw-$service.service" <<EOF
[Unit]
Description=DULI R2 isolated $service
After=network-online.target
[Service]
Type=simple
User=$user
Group=$user
WorkingDirectory=/opt/duli-irw
ExecStart=/opt/duli-node/bin/node /opt/duli-irw/services/recovery-witness/$entry /etc/duli-irw/$service/config.json$initialize
Environment=NODE_OPTIONS=
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/duli-irw/$service
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
CapabilityBoundingSet=
UMask=0077
MemoryMax=512M
TasksMax=64
CPUQuota=100%
Restart=no
TimeoutStopSec=15
[Install]
WantedBy=multi-user.target
EOF
done
if [ "$role" = witness ];then
 for user in irw-forward irw-restore;do
  if ! id "$user" >/dev/null 2>&1;then useradd --system --home-dir "/var/lib/$user" --shell /bin/sh "$user";fi
  passwd -l "$user" >/dev/null 2>&1
  install -d -o root -g root -m 755 "/var/lib/$user" "/var/lib/$user/.ssh"
 done
 install -o root -g root -m 644 "$stage/guest-forward.pub" /var/lib/irw-forward/.ssh/authorized_keys
 install -o root -g root -m 644 "$stage/witness-restore.pub" /var/lib/irw-restore/.ssh/authorized_keys
 cat >/usr/local/sbin/duli-irw-restore <<'EOF'
#!/bin/sh
set -eu
test "$#" = 0 || exit 64
test ! -L /run/duli-irw-restore || exit 65
/usr/bin/install -d -o root -g root -m 700 /run/duli-irw-restore
exec /usr/bin/flock -n -E 75 /run/duli-irw-restore/witness.lock /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/bin /opt/duli-node/bin/node /opt/duli-irw/tests/fixtures/p1315-r2-restore-w.mjs
EOF
 chown root:root /usr/local/sbin/duli-irw-restore;chmod 755 /usr/local/sbin/duli-irw-restore
 printf '%s\n' 'Defaults:irw-restore env_reset' 'irw-restore ALL=(root) NOPASSWD:/usr/local/sbin/duli-irw-restore ""' >/etc/sudoers.d/duli-irw-restore
 chmod 440 /etc/sudoers.d/duli-irw-restore
 visudo -cf /etc/sudoers.d/duli-irw-restore >/dev/null
 cat >/etc/ssh/sshd_config.d/00-duli-management.conf <<'EOF'
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
AddressFamily inet
ListenAddress 10.254.152.20
ListenAddress 10.254.151.20
HostKey /etc/ssh/ssh_host_ed25519_key
AllowUsers wops@10.254.152.1 irw-forward@10.254.151.10 irw-restore@10.254.152.1
AllowAgentForwarding no
AllowTcpForwarding no
AllowStreamLocalForwarding no
X11Forwarding no
PermitTunnel no
Match User irw-forward
    MaxSessions 0
    AllowTcpForwarding local
    PermitOpen 127.0.0.1:9372 127.0.0.1:9374 127.0.0.1:8333
    PermitTTY no
    AllowAgentForwarding no
    AllowStreamLocalForwarding no
    X11Forwarding no
    PermitTunnel no
Match User irw-restore
    ForceCommand /usr/bin/sudo -n -- /usr/local/sbin/duli-irw-restore
    MaxSessions 1
    AllowTcpForwarding no
    AllowStreamLocalForwarding no
    PermitTTY no
Match all
EOF
fi
/usr/sbin/sshd -t
systemctl daemon-reload
systemctl restart ssh
printf '%s\n' '{"rolesInstalled":true,"productionReady":false}'
