#!/usr/bin/env bash
#
# Actually run the artifacts we build and ship (#56).
#
# `npm pack --dry-run` only lists what would go into the tarball; it never loads
# a byte of it. Tests run from source through `tsx`, so `packages/*/dist` is not
# exercised anywhere either. That gap let a workspace daemon build ship that
# crashed before printing its help text. This script closes it in four steps:
#
#   1. run the workspace daemon bundle (`pnpm -C packages/daemon build`);
#   2. pack the publishable tarball, install it into a throwaway consumer
#      project, and run the shipped `cli.js` / `daemon.js` from there;
#   3. boot the packed daemon and require `/status` to answer `"running": true`;
#   4. boot it again with `--hub` and require the Hub bridge to load and dial
#      (#57). Steps 1-3 never configure a Hub, so hub mode is unwitnessed there.
#
# Run it after `pnpm build`. Everything it creates lives under `mktemp -d` and is
# removed on exit, including the daemon process.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="${SMOKE_PORT:-19830}"
HUB_PORT="${SMOKE_HUB_PORT:-19831}"
TOKEN="smoke-token"
BASE_URL="http://127.0.0.1:${PORT}"
HUB_BASE_URL="http://127.0.0.1:${HUB_PORT}"
# Git Bash on Windows can export a backslash-style TMPDIR; paths built from it
# trip the shell's delete guard, so fall back to /tmp when that happens.
BASE_TMP="${TMPDIR:-/tmp}"
case "$BASE_TMP" in *\\*) BASE_TMP=/tmp ;; esac
WORK="$(mktemp -d "$BASE_TMP/bb-smoke.XXXXXX")"
DAEMON_PID=""
LOG=""
# Never touch the developer's real state. The daemon writes
# `$BB_BROWSER_HOME/daemon.json` and, on boot, `cleanupStaleDaemon()` SIGKILLs
# whatever pid that file points at — so without this the smoke test could kill a
# daemon someone is actively using (#58 review).
SMOKE_HOME="$WORK/home"
mkdir -p "$SMOKE_HOME"
export BB_BROWSER_HOME="$SMOKE_HOME"

cleanup() {
  if [ -n "$DAEMON_PID" ] && kill -0 "$DAEMON_PID" 2>/dev/null; then
    kill "$DAEMON_PID" 2>/dev/null || true
    wait "$DAEMON_PID" 2>/dev/null || true
  fi
  rm -rf "$WORK" 2>/dev/null || echo "smoke: could not remove $WORK" >&2
}
trap cleanup EXIT
# A trapped signal handler that returns keeps the script running, which would
# make Ctrl-C look like a pass. Re-raise the exit after cleaning up.
trap 'cleanup; exit 130' INT TERM

fail() {
  echo "smoke: $1" >&2
  if [ -n "$LOG" ] && [ -f "$LOG" ]; then
    echo "--- $LOG ---" >&2
    tail -n 30 "$LOG" >&2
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

# Bundled skills (#287): the tarball must ship skills/ and the offline
# `skills list` / `skills get` commands must work from the packed entry
# without a daemon or Chrome.
SKILLS_JSON="$(node "$BIN/cli.js" skills list --json)" || fail "packed cli.js skills list failed"
echo "$SKILLS_JSON" | grep -q '"name":"bb-browser"' || fail "packed skills list did not include bb-browser"
node "$BIN/cli.js" skills get bb-browser --ref site-system.md > /dev/null \
  || fail "packed cli.js skills get --ref failed"
echo "smoke: packed cli.js lists and reads bundled skills"

# 3. Boot it and ask for /status.
#
#    Two traps to avoid here, both found in review:
#    - `--no-chrome` only skips *launching* Chrome. Without a reachable CDP,
#      `discoverCdpPort` throws and the daemon calls `process.exit(1)` before it
#      ever listens, so a runner with no browser would always fail this step.
#      Passing `--cdp-ws-url` with a dead endpoint short-circuits discovery (it
#      is returned as-is) and the daemon serves while it retries — no browser
#      needed, same code path, deterministic on CI.
#    - Something else may already be listening on $PORT. Checking "did /status
#      say running" *before* liveness lets a stray server fake a pass, so the
#      liveness check comes first and the response must also carry the daemon's
#      own `protocolVersion` field.
if curl -fsS -m 1 -H "Authorization: Bearer $TOKEN" "$BASE_URL/status" > /dev/null 2>&1; then
  fail "something is already answering on $BASE_URL; refusing to grade the packed daemon against it"
fi

LOG="$WORK/daemon.log"
node "$BIN/daemon.js" --no-chrome --cdp-ws-url "ws://127.0.0.1:9/devtools/browser/none" \
  --port "$PORT" --token "$TOKEN" > "$LOG" 2>&1 &
DAEMON_PID=$!

STATUS="$WORK/status.json"

# Poll until the daemon answers, but check liveness first every round: a process
# that died on startup must be reported as such, not masked by a stale response.
wait_for_status() { # pid  port  status-file  label
  local pid="$1" port="$2" out="$3" label="$4" ok=""
  for _ in $(seq 1 40); do
    kill -0 "$pid" 2>/dev/null || fail "$label exited before answering /status"
    if curl -fsS -m 2 -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:$port/status" -o "$out" 2>/dev/null \
      && grep -q '"running":true' "$out" \
      && grep -q '"protocolVersion"' "$out"; then
      ok="yes"
      break
    fi
    sleep 0.25
  done
  [ -n "$ok" ] || fail "$label never reported running on http://127.0.0.1:$port/status"
}

# Give it a moment to actually let go of the port. Backgrounding it and exiting
# straight away leaves a window where the next run's pre-flight probe sees a
# daemon that is on its way out and fails a run that should have passed. If it
# ignores /shutdown, kill it here rather than leaving an orphan that the next
# step (which overwrites DAEMON_PID) can no longer clean up.
stop_daemon() { # port
  curl -fsS -m 5 -X POST -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:$1/shutdown" > /dev/null 2>&1 || true
  for _ in $(seq 1 30); do
    kill -0 "$DAEMON_PID" 2>/dev/null || return 0
    sleep 0.1
  done
  kill -9 "$DAEMON_PID" 2>/dev/null || true
  wait "$DAEMON_PID" 2>/dev/null || true
}

wait_for_status "$DAEMON_PID" "$PORT" "$STATUS" "packed daemon"
echo "smoke: packed daemon answered /status"
stop_daemon "$PORT"

# 4. Hub mode (#57). Steps 1-3 never pass `--hub`, so a daemon that boots and
#    serves `/status` can still die the moment a Hub is configured — that is the
#    half of the entry point nothing above touches. This step asserts the hub
#    wiring itself: the daemon survives `--hub`, the bridge module loads, and it
#    actually dials. A refused connection is the expected outcome, since there is
#    no Hub at :1. (Build-time resolution of `hub-bridge.ts` is caught earlier,
#    by `pnpm build` and by the `--help` run in step 2.)
LOG=""  # nothing to tail yet; the step-3 log belongs to a daemon that already left
if curl -fsS -m 1 -H "Authorization: Bearer $TOKEN" "$HUB_BASE_URL/status" > /dev/null 2>&1; then
  fail "something is already answering on $HUB_BASE_URL; refusing to grade the hub-mode daemon against it"
fi

LOG="$WORK/daemon-hub.log"
node "$BIN/daemon.js" --no-chrome --cdp-ws-url "ws://127.0.0.1:9/devtools/browser/none" \
  --port "$HUB_PORT" --token "$TOKEN" \
  --hub "https://127.0.0.1:1/none" --hub-token "$TOKEN" > "$LOG" 2>&1 &
DAEMON_PID=$!

wait_for_status "$DAEMON_PID" "$HUB_PORT" "$WORK/status-hub.json" "packed daemon with --hub"

# A resolver failure and a refused connection are both "the stream did not come
# up", so the log has to distinguish them explicitly.
if grep -qE 'Cannot find module|ERR_MODULE_NOT_FOUND|ERR_PACKAGE_PATH_NOT_EXPORTED|ERR_UNKNOWN_FILE_EXTENSION' "$LOG"; then
  fail "hub-bridge could not load its module graph in the packed artifact"
fi
grep -q '\[hub-bridge\] Connecting to' "$LOG" || fail "packed daemon never started the Hub bridge"
grep -qE '\[hub-bridge\] Stream error|ECONNREFUSED' "$LOG" || fail "Hub bridge never reported a connect attempt"
echo "smoke: packed daemon loaded the Hub bridge and dialled (refused, as expected)"
stop_daemon "$HUB_PORT"
echo "smoke: ok"
