#!/bin/sh
set -eu
run_id="$1"
case "$run_id" in *[!a-f0-9-]*|'') exit 11;; esac
test "$(id -un)" = duli
incoming="/home/duli/p1315-r2-incoming/$run_id"
project="/home/duli/p1315-r2-source/$run_id"
test ! -e "$project"
mkdir -m 700 -p "$project/runtime"
tar -xf "$incoming/node-v24.16.0-linux-x64.tar.xz" -C "$project/runtime" --strip-components=1
tar -xf "$incoming/recovery-source.tar" -C "$project"
cd "$project"
"$project/runtime/bin/node" tests/fixtures/p1315-r2-linux-stop.mjs
exec "$project/runtime/bin/node" tests/fixtures/p1315-r2-linux-setup.mjs "$run_id"
