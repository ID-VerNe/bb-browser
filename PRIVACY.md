# Privacy Policy — bb-browser

**Last updated:** 2026-12-16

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
analytics, no cloud service. The only outbound request is the CLI's daily npm
registry version check described below.

The CLI itself (not the daemon) contacts `registry.npmjs.org` at most once a day
to read `dist-tags.latest` for `@id-verne/bb-browser`; this is an ordinary HTTPS
request with no cookies, identifiers, or browsing data attached. For npm-global
installs it may then run `npm install -g --prefix <global prefix>` in the
background to install the newer version (opt out with `--no-auto-update` or
`BB_BROWSER_NO_AUTO_UPDATE=1`; disabled by default in CI).

## What data is held in memory

The following **session-state data** lives in memory only; it is not persisted to
disk and is released when the tab closes, the trace/network buffer is cleared, or
the daemon stops:

| Data type | How it's used | Retention |
|-----------|---------------|-----------|
| **Tab URLs and titles** | To list tabs and route commands to the correct tab | In memory only, cleared when the tab closes |
| **Page content** | Snapshot (accessibility tree) and `eval` commands read the page DOM | Not stored; returned to the local CLI only |
| **User activity** | The trace feature records clicks, keystrokes, and scrolling for replay | In memory only, cleared on stop |
| **Network requests** | Network monitoring captures request/response data | In memory only, bounded buffer, cleared on tab close |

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
| **Screenshot PNG** | `$PINIX_HOME` (or `~/.pinix` if unset) `/data/browser/screenshots/<timestamp>.png` | Each `screenshot` command; the command returns a `pinix://` URI to the file | Retained until you delete it; not removed when the tab closes or the daemon stops |
| **Downloaded image** | The path you pass to `bb-browser download <url\|ref> <path> --tab <id>` (resolved to an absolute path by the CLI) | Each `download` command; bytes are written atomically to exactly that path | Retained until you delete it; the daemon never cleans it up |
| **Hub clip data** | `$PINIX_HOME` (or `~/.pinix` if unset) `/data/<clip>/...` | Hub clip write commands persist clip assets/data | Retained until you delete it |
| **Daemon state file** | `$BB_BROWSER_HOME` (or `~/.bb-browser` if unset) `/daemon.json`, mode `0600`; holds PID, host, port, bearer token, CDP host/port | Daemon starts | Removed on graceful shutdown (SIGINT, SIGTERM, or `POST /shutdown`) |
| **Chrome discovery files** | `$BB_BROWSER_HOME` (or `~/.bb-browser` if unset) `/browser/version`, `/browser/cdp-port` | Chrome launch and CDP discovery | Kept across launches for discovery; not auto-cleaned on stop |
| **Update-check cache** | `~/.bb-browser/update-check.json` | CLI update check; holds `checkedAt` and the latest registry version | Overwritten on each refresh; kept as a 24h throttle |
| **Auto-update state/log** | `~/.bb-browser/auto-update.json`, `~/.bb-browser/auto-update.lock`, `~/.bb-browser/auto-update.log` | Automatic background npm update of a global install: attempt timestamp, target version, npm output tail | State/log kept (log capped); lock removed when the worker finishes, stale locks reclaimed after 10 minutes |

## What data is NOT collected

- No personally identifiable information
- No browsing history is recorded or persisted
- No browsing data is transmitted to external servers in local mode (only the
  daily npm registry version check)
- No analytics or telemetry
- No cookies or credentials are persisted to a separate store; the `cookies`
  command reads them in memory for the selected tab and does not write them to disk

## Hub mode (`--hub`)

When the daemon registers to a Pinix Hub, remote callers can invoke the `browser`
clip over the Hub connection. In that mode:

- A remote caller only gets an **allowlist** of commands (navigation, observation
  that does not run attacker-supplied code, interaction, tab/frame/dialog, site
  adapters, stream). Sensitive commands — `eval`, `cookies`, `source`, `network`,
  `trace`, `console`, `errors`, `upload`, `download` — are refused by default.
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

In local mode the daemon communicates exclusively with a Chrome instance on
localhost; the CLI only contacts `registry.npmjs.org` for its own version check
(and npm contacts the registry when applying an auto-update). In Hub mode the Hub
relays invokes and clip data to authorized callers; see SECURITY.md for what that
exposes and how to lock it down.

## Open source

bb-browser is fully open source. You can audit the code at:
https://github.com/ID-VerNe/bb-browser

## Contact

For privacy questions, open an issue at:
https://github.com/ID-VerNe/bb-browser/issues
