# Privacy Policy — bb-browser

**Last updated:** 2026-12-26

## What bb-browser does

bb-browser is a browser automation tool that lets AI agents control your real Chrome
browser through the Chrome DevTools Protocol (CDP). Its components are a CLI and a
local HTTP daemon. This build ships **no MCP server and no Chrome extension**; the
daemon talks to Chrome directly over CDP.

## Data handling

All communication stays **local on your machine** in local mode:

```
AI Agent ↔ CLI ↔ daemon (127.0.0.1:19824) ↔ Chrome (CDP)
```

**No browsing data is sent to any external server.** There is no telemetry, no
analytics, no cloud service. The only routine outbound request is the CLI's
npm registry version check described below (plus optional Chrome/bb-viewer
binary downloads or Hub / site-repo traffic when those features are used).

The CLI itself (not the daemon) contacts `registry.npmjs.org` at most once per
update-check interval — 6 hours by default (`DEFAULT_UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000`
in `packages/cli/src/settings.ts:20`; range 1m ~ 30d, configurable with
`bb-browser config set update-interval <duration>` or `BB_BROWSER_UPDATE_INTERVAL`,
stored in `~/.bb-browser/config.json` under `updateInterval`; env > config.json > default 6h;
1.5s timeout `FETCH_TIMEOUT_MS` in `packages/cli/src/update-check.ts`) — to read
`dist-tags.latest` for `@id-verne/bb-browser`; this is an ordinary HTTPS request with no
cookies, identifiers, or browsing data attached. For npm-global installs it may then run
`npm install -g --prefix <global prefix> @id-verne/bb-browser@<version>
--no-audit --no-fund --loglevel=error` in the background to install the newer version;
on success the background worker stops any running daemon so the next command starts
the new build (`packages/cli/src/auto-update.ts:620-626`). Opt out of auto-update with
`--no-auto-update` or `BB_BROWSER_NO_AUTO_UPDATE=1` (disabled by default in CI unless
`CI=false`); the update check itself still runs. The auto-update failure retry cooldown
remains 24h (`RETRY_MS` in `packages/cli/src/auto-update.ts:41`).

Other outbound network activity only happens when those features run:

- **Managed Chrome / bb-viewer downloads**: if no system Chrome is found, the
  daemon downloads Chrome for Testing from `storage.googleapis.com` or the
  Tencent COS mirror (`chrome.ts`); the first stream downloads `bb-viewer` from
  `pinix-blobs-1251447449.cos.ap-beijing.myqcloud.com` (`hub-bridge.ts`).
- **Site adapters**: `site update` (and the silent background update after other
  `site` commands) clones/fetches the community repo `ID-VerNe/bb-sites` (or
  `BB_SITES_REPO`) over git into `$BB_BROWSER_HOME/bb-sites` (`site.ts`).
- **Hub mode (`--hub`)**: the daemon connects to the configured Pinix Hub and,
  when starting the streamer, may request temporary TURN credentials from
  `<hub>/turn/credentials` (`hub-bridge.ts`).

### `site recommend` and browser history

`bb-browser site recommend` (default last 30 days, `--days <n>` to change) reads
your local browser history **entirely on your machine** to match visited domains
against installed site adapters (`packages/cli/src/commands/site.ts`
`siteRecommend()` → `packages/cli/src/history-sqlite.ts` `getHistoryDomains()`):

- It probes the first existing history database among Chrome, Edge, Brave and
  Arc on macOS, `~/.config/google-chrome/Default/History` on Linux, and Chrome /
  Edge under `%LOCALAPPDATA%` on Windows.
- It copies that database to a temporary file
  (`os.tmpdir()/bb-history-<timestamp>-<random>.db`), queries only the `urls`
  table (URL, title, visit count, last visit time) with the local `sqlite3`
  command-line binary via `execSync`, and deletes the temporary copy in a
  `finally` block.
- The extracted domains and titles never leave your machine and are never
  uploaded; they are only printed to local stdout (or JSON with `--json`). If
  `sqlite3` is unavailable or the query fails, the command returns an empty list.

## What data is held in memory

The following **session-state data** lives in memory only; it is not persisted to
disk and is released when the tab closes, the buffer is cleared, or the daemon
stops (the trace timeline is the exception: `trace stop` preserves it for
querying until the next `trace start` replaces it or the daemon exits):

| Data type | How it's used | Retention |
|-----------|---------------|-----------|
| **Tab URLs and titles** | To list tabs and route commands to the correct tab | In memory only, cleared when the tab closes |
| **Page content** | Snapshot (DOM tree) and `eval` commands read the page DOM | Not stored; returned to the local CLI only |
| **User activity / trace timeline** | The trace feature records clicks, keystrokes, scrolling, navigation and network events for replay and adapter reverse-engineering | In memory only; `trace stop` only sets `active = false` and keeps the timeline queryable (`packages/daemon/src/tab-state.ts` `traceStop()`), until the next `trace start` replaces the session or the daemon exits; bounded to the most recent 10,000 entries (`MAX_TRACE_TIMELINE_ENTRIES`) |
| **Network requests, console messages, JS errors** | Network/console/error monitoring captures request/response data, console output and exceptions | In memory only, bounded per-tab ring buffers (500 network requests, 200 console messages, 100 JS errors), cleared on tab close or `clear` |

### Cookies

Cookie handling has two separate layers:

- **Adapter / `eval` fetches** reuse the browser's existing cookies and session
  state. The daemon does not read those cookies out or make a separate copy; the
  browser handles them natively.
- **The `cookies` command** reads cookies on demand for the selected tab via CDP
  `Network.getCookies` (including `httpOnly` cookies). The values are returned in
  memory only and are **not written to disk**; the command is refused for remote/Hub
  callers by default. See [SECURITY.md](SECURITY.md).

## What touches disk

The daemon does write a small set of local artifacts to disk. These are listed
below with their paths, when they are written, and how long they are kept. **None
of these files is uploaded anywhere**; in local mode they are served only to the
local CLI, and in Hub mode only to authorized Hub callers under the Hub rules in
the next section.

| Artifact | Path | Written when | Retention / cleanup |
|----------|------|--------------|----------------------|
| **Screenshot PNG (daemon)** | `$PINIX_HOME` (or `~/.pinix` if unset) `/data/browser/screenshots/<timestamp>.png` | Each `screenshot` command; the daemon returns a `pinix://browser/screenshots/<timestamp>.png` URI to the file | Retained until you delete it; not removed when the tab closes or the daemon stops |
| **Screenshot PNG (CLI)** | The path you pass to `bb-browser screenshot [path] --tab <id>`, or `<os tmpdir>/bb-screenshot-<timestamp>.png` by default (`packages/cli/src/commands/screenshot.ts`) | Each `screenshot` command when the daemon returns PNG data | Retained until you delete it; not removed when the tab closes or the daemon stops |
| **Downloaded image / file** | The path you pass to `bb-browser download <url\|ref> <path> --tab <id>` or `download wait <path> --tab <id>` (resolved to an absolute path by the CLI; writes are refused inside `$BB_BROWSER_HOME`, `command-dispatch.ts`) | Each `download` command; bytes are written atomically to that path | Retained until you delete it; the daemon never cleans it up |
| **Trace export bundles & spill assets** | Exported `.zip` / `.json` at the path you pass to `trace stop [path]` / `trace export [path]` (default `$PINIX_HOME/data/browser/traces/`); per-action `--screenshots` / `--snapshots` spill to a temp directory during capture (capped at 100 MiB `MAX_TRACE_SPILLED_BYTES`) | When `trace start --screenshots/--snapshots` or `trace stop/export` is used | Exported bundles are retained until you delete them; spill temp dirs are cleaned on next `trace start` / daemon exit |
| **Screen recordings** | The `.webm` / `.mp4` path passed to `record start [path]` (default `$PINIX_HOME/data/browser/recordings/`, writes refused inside `$BB_BROWSER_HOME`) | When `bb-browser record start` is used (requires host `ffmpeg`) | Retained until you delete it |
| **Encrypted auth vault (opt-in)** | `$BB_BROWSER_HOME/vault.enc` (mode `0600`, AES-256-GCM + scrypt) and, if neither `BB_AUTH_VAULT_KEY`/`BB_BROWSER_VAULT_KEY` nor an OS keychain is used, `$BB_BROWSER_HOME/.vault.key` (mode `0600`) | Only when you explicitly run `bb-browser auth save` | Retained locally until you run `bb-browser auth delete` or delete the file; never transmitted externally |
| **Hub clip data** | `$PINIX_HOME` (or `~/.pinix` if unset) `/data/<clip>/...` | Hub clip write commands persist clip assets/data | Retained until you delete it |
| **Daemon state file** | `$BB_BROWSER_HOME` (or `~/.bb-browser` if unset) `/daemon.json`, mode `0600`; holds PID, host, port, bearer token, CDP host/port (and optional CDP WebSocket URL) | Daemon starts | Removed on graceful shutdown (SIGINT, SIGTERM, or `POST /shutdown`) |
| **Chrome discovery files & managed profile** | `$BB_BROWSER_HOME` (or `~/.bb-browser` if unset) `/browser/version`, `/browser/cdp-port`, downloaded Chrome under `/browser/chrome-<platform>/`; daemon-launched Chrome profile under `$BB_BROWSER_HOME/chrome-data` (`chrome.ts`), CLI-launched profile under `~/.bb-browser/browser/user-data` (`cdp-discovery.ts`, hardcoded home dir) | Chrome launch and CDP discovery | Discovery files and profile are kept across launches; not auto-cleaned on stop |
| **Site adapter directories** | `$BB_BROWSER_HOME` (or `~/.bb-browser` if unset) `/sites` (private adapters) and `/bb-sites` (community git clone) | `site update` / background `site` updates / user-created adapters | Retained until you delete them |
| **Config file** | `~/.bb-browser/config.json` (always under `os.homedir()`, written by `bb-browser config set/unset update-interval`, atomic temp file + rename; `packages/cli/src/settings.ts:51,137-168`) | Stores `updateInterval` (default 6h, range 1m ~ 30d; `BB_BROWSER_UPDATE_INTERVAL` overrides it) | Retained until you delete it or `config unset update-interval` removes the key |
| **Update-check cache** | `~/.bb-browser/update-check.json` (always under `os.homedir()`, not `$BB_BROWSER_HOME`) | CLI update check; holds `checkedAt` and the latest registry version (`null` on refresh failure) | Overwritten on each refresh; kept as the configured update interval throttle (default 6h) |
| **Auto-update state/log** | `~/.bb-browser/auto-update.json`, `~/.bb-browser/auto-update.lock`, `~/.bb-browser/auto-update.log` (always under `os.homedir()`) | Automatic background npm update of a global install: attempt timestamp, target version, npm output tail | State/log kept (log capped at 16,000 characters; failure message at 2,000); lock removed when the worker finishes, stale locks reclaimed after 10 minutes; failure retry cooldown is fixed at 24h (`RETRY_MS`) |
| **Temp files** | `<os tmpdir>/bb-history-<timestamp>-<random>.db` (deleted in `finally`); `<os tmpdir>/bb-browser-cdp-cache.json` (OpenClaw CDP cache, 30s TTL) | `site recommend` history copy; OpenClaw CDP discovery | History copy is deleted immediately after query; CDP cache is overwritten on next discovery |

## What data is NOT collected

- No personally identifiable information
- No browsing history is recorded or persisted by bb-browser (existing browser history is only read locally by `site recommend`, as described above)
- No browsing data is transmitted to external servers in local mode (only the
  configured-interval npm registry version check, default 6h, plus optional downloads/updates)
- No analytics or telemetry
- No cookies are persisted to a separate store; the `cookies` command reads them
  in memory for the selected tab and does not write them to disk. Credentials are
  only persisted locally if you explicitly opt in via `bb-browser auth save`
  (encrypted with AES-256-GCM in `$BB_BROWSER_HOME/vault.enc`, mode `0600`, never
  transmitted externally)

## Hub mode (`--hub`)

When the daemon registers to a Pinix Hub, remote callers can invoke the `browser`
clip over the Hub connection. In that mode:

- A remote caller only gets an **allowlist** of commands (navigation, observation
  that does not run attacker-supplied code, interaction, tab/session/frame/dialog,
  stream; the `site_*` methods are also classified as remote-allowed in
  `security.ts`, though the daemon currently registers only non-site commands on
  the browser clip). Sensitive commands — `eval`, `cookies`, `source`, `network`,
  `trace`, `console`, `errors`, `upload`, `download`, `clipboard`, `auth`,
  `record` — are refused by default.
- Remote callers may only navigate to `http:`, `https:`, and `about:blank` URLs,
  and are kept off loopback and private networks; `file://` stays local-only.
- If `BB_CLIP_TOKEN` (or `PINIX_CLIP_TOKEN`) is set, every remote command invoke
  must carry the matching token; the Hub only forwards it and verification happens
  in the daemon. Two paths take no token: the clip **data** path (`pinix.v2.DataCommand`
  has no `clip_token` field, so with a token configured those data commands are
  refused up front rather than passed through ungated) and `GetClipWeb`, which only
  serves the bundled viewer assets. With no token configured, data I/O runs ungated
  — see the note in [SECURITY.md](SECURITY.md).
- The full threat model, opt-out environment variables, and operator hardening
  checklist live in [SECURITY.md](SECURITY.md).

## Third parties

In local mode the daemon communicates only with the local Chrome instance;
the CLI contacts `registry.npmjs.org` for its configurable-interval version check
(default 6h, as described above) (and npm contacts the registry when applying an auto-update). Additional network
contacts occur only for optional features: Chrome for Testing downloads
(`storage.googleapis.com` or the Tencent COS mirror), `bb-viewer` download
(Tencent COS), `site update` (GitHub `ID-VerNe/bb-sites` or `BB_SITES_REPO`),
and Pinix Hub connections when `--hub` is configured (including
`GET /turn/credentials`). In Hub mode the Hub relays invokes and clip data to
authorized callers; see SECURITY.md for what that exposes and how to lock it
down.

## Open source

bb-browser is fully open source. You can audit the code at:
https://github.com/ID-VerNe/bb-browser

## Contact

For privacy questions, open an issue at:
https://github.com/ID-VerNe/bb-browser/issues
