#!/bin/sh
set -eu
cd "$(dirname "$0")"
umask 077
account=/home/data/duli/deploy/account
test -s published-library.json
test -s public-retrieve.key
docker network inspect duli-knowledge-api >/dev/null 2>&1 || docker network create --internal duli-knowledge-api >/dev/null
install -o 1000 -g 1000 -m 0400 public-retrieve.key "$account/secrets/weknora-retrieve.key"
python3 -B - "$account/knowledge.env" <<'PY'
import json
from pathlib import Path
import sys
libraries = json.loads(Path('published-library.json').read_text())
Path(sys.argv[1]).write_text("DULI_PUBLIC_WEKNORA_ORIGIN=http://weknora-api:8080\n"
    "DULI_PUBLIC_WEKNORA_KEY_FILE=/run/secrets/weknora-retrieve.key\n"
    "DULI_PUBLIC_WEKNORA_LIBRARIES='" + json.dumps(libraries, ensure_ascii=False, separators=(',', ':')) + "'\n")
PY
cd "$account"
sh compose.sh config -q
sh compose.sh up -d --wait --wait-timeout 75 api
