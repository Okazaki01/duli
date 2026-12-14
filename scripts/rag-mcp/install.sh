#!/bin/sh
# Ubuntu release installer; invoked over the existing maintenance SSH connection.
set -eu
stage=$1
ref=$2
fingerprint=$3
case "$ref" in ${DULI_RAG_REGISTRY_PREFIX:-registry.example.com/duli}/*@sha256:*) ;; *) exit 2;; esac
digest=${ref##*@sha256:}
printf '%s\n' "$digest" | grep -Eq '^[0-9a-f]{64}$'
case "$stage" in /tmp/duli-rag-release.*) ;; *) exit 2;; esac
cd "$stage"
sha256sum -c files.sha256 >/dev/null
docker pull "$ref" >/dev/null

root=/opt/duli-rag
sockdir=/srv/duli-rag/run
reader=duli-rag-reader
service=duli-rag-svc
home_dir=/var/lib/duli-rag-reader
getent group duli-rag >/dev/null || groupadd --system duli-rag
getent passwd "$service" >/dev/null || useradd --system --no-create-home --home-dir /nonexistent --gid duli-rag --shell /usr/sbin/nologin "$service"
getent passwd "$reader" >/dev/null || useradd --system --no-create-home --home-dir "$home_dir" --gid duli-rag --shell /bin/sh "$reader"
test "$(id -gn "$service")" = duli-rag && test "$(id -Gn "$reader")" = duli-rag
test "$(getent passwd "$reader" | cut -d : -f 6)" = "$home_dir"
install -d -m 0755 "$root" "$root/releases" /srv/duli-rag
install -d -m 2750 -o "$service" -g duli-rag "$sockdir"
install -d -m 0755 -o root -g root "$home_dir" "$home_dir/.ssh"

# Install only the already-authenticated maintenance public key, with a forced stdio bridge.
# Any different existing reader configuration belongs to its administrator.
python3 - "$fingerprint" "$home_dir/.ssh/authorized_keys" <<'PY'
import base64, hashlib, os, pathlib, pwd, sys
fingerprint, dst = sys.argv[1:]
found = []
for row in (pathlib.Path(pwd.getpwnam('ubuntu').pw_dir)/'.ssh/authorized_keys').read_text().splitlines():
    fields = row.split()
    if not fields or row.lstrip().startswith('#'): continue
    for i in range(len(fields)-1):
        if fields[i] not in ('ssh-ed25519','ssh-rsa','ecdsa-sha2-nistp256','ecdsa-sha2-nistp384','ecdsa-sha2-nistp521'): continue
        blob = base64.b64decode(fields[i+1],validate=True)
        actual = 'SHA256:'+base64.b64encode(hashlib.sha256(blob).digest()).decode().rstrip('=')
        if actual == fingerprint:
            # Never weaken source-address or other options on an existing maintenance key.
            if i != 0: raise SystemExit('maintenance public key has extra restrictions; preserve them before adding a reader')
            found.append(' '.join(fields[i:i+2]))
        break
if len(found)!=1: raise SystemExit('authenticated public key not uniquely present')
line='restrict,command="/usr/bin/python3 -I /opt/duli-rag/current/bridge.py --socket /srv/duli-rag/run/mcp.sock" '+found[0]+'\n'
p=pathlib.Path(dst)
if p.exists() and p.read_text()!=line: raise SystemExit('existing reader key rules differ')
if not p.exists():
    with p.open('x') as f: f.write(line)
os.chmod(p,0o644)
PY

release=$root/releases/$(sha256sum files.sha256 | cut -d' ' -f1)
install -d -m 0755 "$release"
for file in bridge.py compose.json; do
  if [ -f "$release/$file" ]; then cmp -s "$file" "$release/$file" || exit 3
  else install -m 0644 "$file" "$release/$file"; fi
done
export DULI_RAG_UID="$(id -u "$service")" DULI_RAG_GID="$(id -g "$service")" DULI_RAG_SOCKET_DIR="$sockdir"
printf 'DULI_RAG_UID=%s\nDULI_RAG_GID=%s\nDULI_RAG_SOCKET_DIR=%s\n' "$DULI_RAG_UID" "$DULI_RAG_GID" "$sockdir" > "$release/.env"
old=$(readlink -f "$root/current" || true)
apply_release() {
  dir=$1
  docker compose --env-file "$dir/.env" -p duli-rag-nonprod -f "$dir/compose.json" up -d --no-build --pull never --wait --wait-timeout 75
}
if ! apply_release "$release"; then
  if [ -f "$old/compose.json" ]; then apply_release "$old"; else
    docker compose --env-file "$release/.env" -p duli-rag-nonprod -f "$release/compose.json" down
  fi
  exit 4
fi
ln -sfn "$release" "$root/next"
mv -Tf "$root/next" "$root/current"
cid=$(docker compose --env-file "$release/.env" -p duli-rag-nonprod -f "$release/compose.json" ps -q duli-rag)
docker inspect --format 'image={{.Config.Image}} health={{.State.Health.Status}} network={{.HostConfig.NetworkMode}} readonly={{.HostConfig.ReadonlyRootfs}} memory={{.HostConfig.Memory}}' "$cid"
stat -c 'socket_mode=%a' "$sockdir/mcp.sock"
