#!/usr/bin/env bash
#
# Actually run the artifacts we build and ship (#56).
#
# `npm pack --dry-run` only lists what would go into the tarball; it never loads
# a byte of it. Tests run from source through `tsx`, so `packages/*/dist` is not
# exercised anywhere either. That gap let a workspace daemon build ship that
# crashed before printing its help text. This script closes it in three steps:
#
#   1. run the workspace daemon bundle (`pnpm -C packages/daemon build`);
#   2. pack the publishable tarball, install it into a throwaway consumer
#      project, and run the shipped `cli.js` / `daemon.js` from there;
#   3. boot the packed daemon and require `/status` to answer `"running": true`.
#
# Run it after `pnpm build`. Everything it creates lives under `mktemp -d` and is
# removed on exit, including the daemon process.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="${SMOKE_PORT:-19830}"
TOKEN="smoke-token"
BASE_URL="http://127.0.0.1:${PORT}"
# Git Bash on Windows can export a backslash-style TMPDIR; paths built from it
# trip the shell's delete guard, so fall back to /tmp when that happens.
BASE_TMP="${TMPDIR:-/tmp}"
case "$BASE_TMP" in *\\*) BASE_TMP=/tmp ;; esac
WORK="$(mktemp -d "$BASE_TMP/bb-smoke.XXXXXX")"
DAEMON_PID=""

cleanup() {
  if [ -n "$DAEMON_PID" ] && kill -0 "$DAEMON_PID" 2>/dev/null; then
    kill "$DAEMON_PID" 2>/dev/null || true
  fi
  rm -rf "$WORK" 2>/dev/null || echo "smoke: could not remove $WORK" >&2
}
trap cleanup EXIT

fail() {
  echo "smoke: $1" >&2
  if [ -f "$WORK/daemon.log" ]; then
    echo '--- daemon.log ---' >&2
    tail -n 30 "$WORK/daemon.log" >&2
  fi
  exit 1
}

cd "$ROOT"

# 1. Workspace bundle. This is the artifact a dev-mode CLI falls back to
#    (`daemon-manager.ts` resolves `../../daemon/dist/index.js`), so it has to
#    start on its own even though npm users never see it.
[ -f packages/daemon/dist/index.js ] || fail "packages/daemon/dist/index.js is missing; run 'pnpm build' first"
node packages/daemon/dist/index.js --help > /dev/null 2>&1 || fail "workspace daemon bundle cannot even print its help text"
echo "smoke: workspace daemon bundle starts"

# 2. Pack + install. Installing the tarball (rather than running it in place)
#    also proves `files` and the bin entries survive packaging.
PACKED="$(npm pack --pack-destination "$WORK" --silent | tail -n 1)"
[ -n "$PACKED" ] || fail "npm pack produced no tarball"
echo "smoke: packed $PACKED"

mkdir -p "$WORK/consumer"
cd "$WORK/consumer"
npm init -y > /dev/null
npm install --no-audit --no-fund "$WORK/$PACKED" > /dev/null

BIN="$WORK/consumer/node_modules/@id-verne/bb-browser/dist"
[ -f "$BIN/cli.js" ] || fail "tarball has no dist/cli.js"
[ -f "$BIN/daemon.js" ] || fail "tarball has no dist/daemon.js"

VERSION="$(node "$BIN/cli.js" --version)" || fail "packed cli.js exited non-zero"
echo "smoke: packed cli.js reports $VERSION"
node "$BIN/daemon.js" --help > /dev/null 2>&1 || fail "packed daemon.js cannot print its help text"
echo "smoke: packed daemon.js starts"

# 3. Boot it and ask for /status. `--no-chrome` keeps this independent of any
#    browser on the runner; the daemon is expected to serve while CDP is down.
node "$BIN/daemon.js" --no-chrome --port "$PORT" --token "$TOKEN" > "$WORK/daemon.log" 2>&1 &
DAEMON_PID=$!

STATUS="$WORK/status.json"
RUNNING=""
for _ in $(seq 1 40); do
  if curl -fsS -m 2 -H "Authorization: Bearer $TOKEN" "$BASE_URL/status" -o "$STATUS" 2>/dev/null \
    && grep -q '"running":true' "$STATUS"; then
    RUNNING="yes"
    break
  fi
  kill -0 "$DAEMON_PID" 2>/dev/null || fail "packed daemon exited before answering /status"
  sleep 0.25
done
[ -n "$RUNNING" ] || fail "packed daemon never reported running on $BASE_URL/status"
echo "smoke: packed daemon answered /status"

curl -fsS -m 5 -X POST -H "Authorization: Bearer $TOKEN" "$BASE_URL/shutdown" > /dev/null 2>&1 || true
echo "smoke: ok"
