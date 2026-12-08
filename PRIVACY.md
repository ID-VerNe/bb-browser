# Privacy Policy — bb-browser

**Last updated:** 2026-12-08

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

**No data is sent to any external server.** There is no telemetry, no analytics, no
cloud service.

## What data is accessed

When you use bb-browser, the daemon accesses the following data **in memory only**:

| Data type | How it's used | Stored? |
|-----------|---------------|---------|
| **Tab URLs and titles** | To list tabs and route commands to the correct tab | In memory only, cleared when the tab closes |
| **Page content** | Snapshot (accessibility tree) and `eval` commands read the page DOM | Not stored; returned to the local CLI only |
| **Authentication state** | Adapter / `eval` fetches use the browser's existing cookies/sessions | Cookies are not read, extracted, or stored; the browser handles them natively |
| **User activity** | The trace feature records clicks, keystrokes, and scrolling for replay | In memory only, cleared on stop |
| **Network requests** | Network monitoring captures request/response data | In memory only, bounded buffer, cleared on tab close |

## What data is NOT collected

- No personally identifiable information
- No browsing history is recorded or persisted
- No data is transmitted to external servers in local mode
- No analytics or telemetry
- No cookies or credentials are extracted or stored

## Data retention

All data exists only in memory during the browser session. Nothing is written to
disk by the daemon. When the browser is closed or the daemon stops, the in-memory
data is gone.

## Hub mode (`--hub`)

When the daemon registers to a Pinix Hub, remote callers can invoke the `browser`
clip over the Hub connection. In that mode:

- A remote caller only gets an **allowlist** of commands (navigation, observation
  that does not run attacker-supplied code, interaction, tab/frame/dialog, site
  adapters, stream). Sensitive commands — `eval`, `cookies`, `source`, `network`,
  `trace`, `console`, `errors`, `upload` — are refused by default.
- Remote callers may only navigate to `http:`, `https:`, and `about:blank` URLs,
  and are kept off loopback and private networks; `file://` stays local-only.
- If `BB_CLIP_TOKEN` (or `PINIX_CLIP_TOKEN`) is set, every remote invoke and clip
  data read/write must carry the matching token. The Hub only forwards it;
  verification happens in the daemon.
- The full threat model, opt-out environment variables, and operator hardening
  checklist live in [SECURITY.md](SECURITY.md).

## Third parties

In local mode the daemon communicates exclusively with a Chrome instance on
localhost. In Hub mode the Hub relays invokes and clip data to authorized callers;
see SECURITY.md for what that exposes and how to lock it down.

## Open source

bb-browser is fully open source. You can audit the code at:
https://github.com/ID-VerNe/bb-browser

## Contact

For privacy questions, open an issue at:
https://github.com/ID-VerNe/bb-browser/issues
