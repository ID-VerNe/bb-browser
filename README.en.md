<div align="center">

# bb-browser

### BadBoy Browser

**Your browser is the API. No keys. No bots. No scrapers.**

[![npm](https://img.shields.io/npm/v/@id-verne/bb-browser?color=CB3837&logo=npm)](https://www.npmjs.com/package/@id-verne/bb-browser)
[![release](https://img.shields.io/github/v/release/ID-VerNe/bb-browser?color=CB3837)](https://github.com/ID-VerNe/bb-browser/releases)
[![Node.js](https://img.shields.io/badge/Node.js-18+-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![License](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[English](README.en.md) · [中文](README.md)

</div>

---

> **This is a maintained fork of [epiral/bb-browser](https://github.com/epiral/bb-browser).**
> Upstream has had no commits since 2026-05-29; this fork is a superset of it and
> carries the security hardening (see [SECURITY.md](SECURITY.md)). The unscoped
> `bb-browser` on npm is the unmaintained 0.14.2 **and is affected by
> GHSA-mj8h-j29c-jjw9 — do not use it.**

You're already logged into Twitter, Reddit, YouTube, Zhihu, Bilibili, LinkedIn, GitHub — bb-browser lets AI agents **use that directly**.

```bash
bb-browser site twitter/search "AI agent"       # search tweets
bb-browser site zhihu/hot                        # trending on Zhihu
bb-browser site arxiv/search "transformer"       # search papers
bb-browser site eastmoney/stock "茅台"            # real-time stock quote
bb-browser site boss/search "AI engineer"        # search jobs
bb-browser site wikipedia/summary "Python"       # Wikipedia summary
bb-browser site youtube/transcript             # full transcript (run on the video page; optional language arg, e.g. --lang en or positional en)
bb-browser site stackoverflow/search "async"     # search SO questions
```

**50 platforms, ~150 commands** — the exact list and counts change as
adapters are added; run `bb-browser site list` for the current surface (measured
2026-12-23 via `bb-browser site list --json`: 50 platforms / 146 entries,
including 2 internal helper modules `twitter/_helper` and `xueqiu/_helper`, i.e.
144 runnable commands). All
using your real browser's login state. [Community adapters →](https://github.com/ID-VerNe/bb-sites)

## The idea

The internet was built for browsers. AI agents have been trying to access it through APIs — but 99% of websites don't offer one.

bb-browser flips this: **instead of forcing websites to provide machine interfaces, let machines use the human interface directly.** The adapter runs `eval` inside your browser tab, calls `fetch()` with your cookies, or invokes the page's own webpack modules. The website thinks it's you. Because it **is** you.

| | Playwright / Selenium | Scraping libs | bb-browser |
|---|---|---|---|
| Browser | Headless, isolated | No browser | Your real Chrome |
| Login state | None, must re-login | Cookie extraction | Already there |
| Anti-bot | Detected easily | Cat-and-mouse | Invisible — it IS the user |
| Complex auth | Can't replicate | Reverse engineer | Page handles it itself |

## Quick Start

### Install

```bash
npm install -g @id-verne/bb-browser
```

Each release publishes to npm and attaches the matching `.tgz` tarball to
[Releases](https://github.com/ID-VerNe/bb-browser/releases), so every tagged
release ships an attached offline bundle. To pull a past version from npm
instead, run `npm pack @id-verne/bb-browser@<version>`. To build an offline
bundle yourself from source, run `npm pack` in a clone of this repository.

If a Release is missing or has lost its asset, re-run the Publish workflow
manually with `repair_tag=<tag>` to backfill it; this repairs the existing
Release only and does not publish a new npm version or create a new tag.

From source:

```bash
git clone https://github.com/ID-VerNe/bb-browser && cd bb-browser
pnpm install && pnpm build && npm link
```

**Auto-update:** a CLI installed with `npm install -g` checks the npm registry
every 6 hours by default (`dist-tags.latest`, cached for the configured interval at
`~/.bb-browser/update-check.json`; runs in the background, never blocking the
command and never polluting `--json` / non-TTY output). Interval priority is
`BB_BROWSER_UPDATE_INTERVAL` env > `~/.bb-browser/config.json` (key `updateInterval`) >
default `6h`; format `<positive integer><m|h|d>`, range 1m–30d. Change the interval with
`bb-browser config set update-interval <duration>` (`30m`, `6h`, `1d`), restore the
default with `bb-browser config unset update-interval`, or override per environment with
`BB_BROWSER_UPDATE_INTERVAL`; `bb-browser config` shows the effective value and source
(`--json` returns `{key,value,intervalMs,source,default,configPath,warning?}`); invalid or
corrupt config is ignored with a warning and falls back to the default. When a newer version
exists it runs
`npm install -g --prefix <current global prefix> @id-verne/bb-browser@<version>`
in a detached worker, so no manual upgrade is needed. Outcomes are recorded in
`~/.bb-browser/auto-update.json` (lock file `~/.bb-browser/auto-update.lock`,
log `~/.bb-browser/auto-update.log`); after a failed attempt it does not retry
for 24h and falls back to the manual upgrade hint (independent of the check interval).
Source checkouts, `npm link`,
and pnpm/other global layouts are not auto-updated and keep printing the manual
upgrade hint. Disable auto-update with `--no-auto-update` or
`BB_BROWSER_NO_AUTO_UPDATE=1` (CI environments disable it by default; override
with `CI=false`; this only disables auto-update, not the version check).
A successful auto-update stops any running daemon so the next command spawns the
new build. When reusing a daemon, the CLI also replaces it (with one stderr warning,
silent under `--json`) if its reported build version (the `/status` `version` field,
`0.0.0-dev` when not injected in dev builds) is missing or differs from the CLI's.
Within the same build, a protocol mismatch is not fatal and still prints a
`bb-browser daemon stop` hint on first reuse.

### Use

```bash
bb-browser site update        # pull community adapters
bb-browser site recommend     # see which adapters match your browsing habits (default last 30 days, override with --days <n>)
bb-browser site zhihu/hot     # go
```

### OpenClaw

If you use [OpenClaw](https://openclaw.ai), adapter JS runs directly through OpenClaw's built-in browser — no separate browser setup required (the CLI still auto-starts the local daemon to read adapter metadata via `site_info`):

```bash
bb-browser site reddit/hot --openclaw
bb-browser site xueqiu/hot-stock 5 --openclaw --jq '.items[] | {name, changePercent}'
```

Skill on ClawHub: [bb-browser-openclaw](https://clawhub.ai/yan5xu/bb-browser)

### Agent integration (Claude Code / Cursor / Codex)

Install the bundled, version-matched agent skill into your workspace or home directory in one command (runs offline without starting the daemon or Chrome):

```bash
bb-browser skills install                           # installs into .agents/skills/bb-browser
bb-browser skills install --target claude           # installs into .claude/skills/bb-browser
bb-browser skills install --global --target claude  # installs into ~/.claude/skills/bb-browser
bb-browser skills list                              # list bundled skills
bb-browser skills get bb-browser                    # print SKILL.md to stdout
bb-browser skills get bb-browser --ref site-system.md
```

bb-browser does **not** ship an MCP server — it was removed upstream before 0.14, and
the `--mcp` flag still documented in the upstream README does not exist
(upstream [#233](https://github.com/epiral/bb-browser/issues/233),
[#235](https://github.com/epiral/bb-browser/issues/235)). Agents drive it by running
the CLI, which needs no protocol layer:

```bash
bb-browser open https://example.com    # prints tabId, e.g. 8c08
bb-browser snap -i --tab 8c08          # refs for the interactive elements
bb-browser click '@3' --tab 8c08       # click element (quote @ref in PowerShell)
```

> **Windows PowerShell (`pwsh`) note:** `@` is splatting/array syntax in PowerShell,
> so `@` refs must be wrapped in single quotes, e.g. `bb-browser click '@3' --tab 8c08`;
> writing `@3` bare fails with "missing ref parameter" (bash/zsh/cmd need no quotes).

## Community site adapters

Community-driven via [bb-sites](https://github.com/ID-VerNe/bb-sites). One JS file per
command; run `bb-browser site list` for the current, authoritative list. The table
below is an illustrative sample, not a full inventory. Private adapters in
`~/.bb-browser/sites/` take priority over the community repo
(`~/.bb-browser/bb-sites/`), and the community repo URL can be overridden with
`BB_SITES_REPO`.

| Category | Platforms | Commands |
|----------|-----------|----------|
| **Search** | Google, Baidu, Bing, DuckDuckGo, Sogou WeChat | search |
| **Social** | Twitter/X, Reddit, Weibo, Xiaohongshu, Jike, LinkedIn, Hupu | search, feed, thread, user, notifications, hot |
| **News** | BBC, Reuters, 36kr, Toutiao, Eastmoney | news, search, newsflash, hot |
| **Dev** | GitHub, StackOverflow, HackerNews, CSDN, cnblogs, V2EX, Dev.to, npm, PyPI, arXiv | search, issues, repo, top, thread, package |
| **Video** | YouTube, Bilibili | search, video, transcript, popular, comments, feed |
| **Entertainment** | Douban, IMDb, Genius, Qidian | movie, search, top250 |
| **Finance** | Xueqiu, Eastmoney, Yahoo Finance | stock, hot stocks, feed, watchlist, search |
| **Jobs** | BOSS Zhipin, LinkedIn | search, detail, profile |
| **Knowledge** | Wikipedia, Zhihu, Open Library | search, summary, hot, question |
| **Shopping** | SMZDM | search deals |
| **Tools** | Youdao, GSMArena, Product Hunt, Ctrip | translate, phone specs, trending products |

## 10 minutes to add any website

```bash
bb-browser guide    # full tutorial
```

Tell your AI agent: *"turn XX website into a CLI"*. It reads the guide, reverse-engineers the API with `network --with-body`, writes the adapter, tests it, and submits a PR. All autonomously.

Three tiers of adapter complexity:

| Tier | Auth method | Example | Time |
|------|-------------|---------|------|
| **1** | Cookie (fetch directly) | Reddit, GitHub, V2EX | ~1 min |
| **2** | Bearer + CSRF token | Twitter, Zhihu | ~3 min |
| **3** | Webpack injection / Pinia store | Twitter search, Xiaohongshu | ~10 min |

We tested this: **20 AI agents ran in parallel, each independently reverse-engineered a website and produced a working adapter.** The marginal cost of adding a new website to the agent-accessible internet is approaching zero.

## What this means for AI agents

Without bb-browser, an AI agent's world is: **files + terminal + a few APIs with keys.**

With bb-browser: **files + terminal + the entire internet.**

An agent can now, in under a minute:

```bash
# Cross-platform research on any topic
bb-browser site arxiv/search "retrieval augmented generation"
bb-browser site twitter/search "RAG"
bb-browser site devto/search "RAG"
bb-browser site stackoverflow/search "RAG implementation"
bb-browser site zhihu/search "RAG"
bb-browser site 36kr/newsflash
```

Six platforms, six dimensions, structured JSON. Faster and broader than any human researcher.

## Also a full browser automation tool

```bash
bb-browser open https://example.com    # prints tabId, e.g. 8c08
bb-browser goto https://example.com/next --tab 8c08   # navigate in the same tab
bb-browser snap -i --tab 8c08          # accessibility tree
bb-browser click '@3' --tab 8c08       # click element (quote @ref in PowerShell)
bb-browser fill '@5' "hello" --tab 8c08  # fill input
bb-browser check '@7' --tab 8c08       # check checkbox (reads back state to verify)
bb-browser upload '@5' "./file.png" --tab 8c08   # upload file
bb-browser upload 'input[type=file]' "./a.pdf" --nth 1 --tab 8c08  # upload 2nd selector match
bb-browser frame "#iframe-id" --tab 8c08  # switch into a same-origin iframe (eval follows)
bb-browser frame main --tab 8c08          # back to the main frame
bb-browser dialog accept --tab 8c08       # arm-first; handles an already-open dialog immediately
bb-browser dialog accept "text" --tab 8c08 # arm a handler that accepts a prompt with text
bb-browser press Enter --tab 8c08        # send a key
bb-browser press Control+a --wait-for "document.readyState==='complete'" --timeout 5000 --tab 8c08
bb-browser press Ctrl+V --tab 8c08       # chord (Ctrl/Meta/Alt/Shift aliases); native paste is not guaranteed, see note below
bb-browser eval "document.title" --tab 8c08    # run JS
bb-browser eval "fetch('/api/me').then(r=>r.json())" --tab 8c08  # authenticated fetch
bb-browser eval "const t = document.title; t" --tab 8c08 --scoped   # isolated scope, repeatable const
bb-browser eval "(async()=>{await new Promise(r=>setTimeout(r,45000));return 'done'})()" --tab 8c08 --timeout 60000  # 60s per eval
bb-browser network requests --with-body --json --tab 8c08        # capture traffic
bb-browser trace start --tab 8c08        # record action + network timeline
bb-browser trace events --tab 8c08       # inspect the timeline
bb-browser trace stop                    # stop recording (data kept)
bb-browser status                        # managed browser / daemon state
bb-browser screenshot page.png --tab 8c08      # take screenshot
bb-browser screenshot full.png --full --wait-for "document.querySelector('#app')" --wait-network-idle --timeout 10000 --tab 8c08  # full-page screenshot after content/network settles
bb-browser click '@new-secret' --tab 8c08 --wait-for "document.querySelectorAll('input').length > 0" --wait-network-idle --timeout 10000
bb-browser snap -i --tab 8c08 --wait-for "document.querySelectorAll('input').length > 0" --wait-network-idle --timeout 10000  # wait for hydration before snapshot
bb-browser download https://example.com/a.png ./a.png --tab 8c08  # download an image by URL
bb-browser download '@3' ./hero.png --tab 8c08   # download an image by snapshot ref
```

Run `bb-browser <command> --help` to see just that command's arguments and options.

> **Press chords and paste limits**: modifiers `Control`/`Ctrl`, `Meta`/`Cmd`/`Command`, `Alt`/`Option`, and `Shift` are accepted case-insensitively (e.g. `Control+a`, `Ctrl+V`, `Meta+V`, `Shift+Tab`). CDP-synthesized key events do not reliably trigger the browser's native clipboard paste, and `Ctrl/Cmd+V` no longer types a literal `V`; the response may carry a `warning`. To set a value reliably, prefer `fill <ref> <text>` (`Input.insertText`); for React controlled components, use the native value setter plus a dispatched `input` event. The same-origin cross-tab secret relay (`localStorage`, delete-after-use, return only the length) is documented in `skills/bb-browser/SKILL.md`.

### Command surface

| Group | Commands |
|-------|----------|
| Navigation | `open <url> [--tab <tabId>] [--wait-for <js>] [--wait-network-idle] [--timeout <ms>]`, `goto <url> --tab <tabId>`, `back`, `forward`, `reload`, `close` |
| Observe | `snap [-i] [-c] [-d <n>] [-s <selector>] [--wait-for <js>] [--wait-network-idle] [--timeout <ms>]` (alias `snapshot`), `screenshot [path] [--full] [--wait-for <js>] [--wait-network-idle] [--timeout <ms>]`, `download <url\|ref> <path>`, `get text\|url\|title\|value\|html [ref]`, `eval "<js>" [--tab <tabId> \| --domain <host>] [--args <json>] [--timeout <ms>] [--scoped]` |
| Interact | `click <ref> [--wait-for <js>] [--wait-network-idle] [--timeout <ms>]`, `hover <ref>`, `fill <ref> <text>`, `type <ref> <text>`, `check <ref>`, `uncheck <ref>`, `select <ref> <value>`, `upload <ref\|selector> <files...> [-s <selector>] [--nth <index>]`, `press <key> [--wait-for <js>] [--timeout <ms>]`, `scroll <up\|down\|left\|right> [px]` |
| Frame / dialog | `frame <selector>`, `frame main`, `dialog accept\|dismiss ["text"]` |
| Tabs | `tab [list]`, `tab new [url]`, `tab select <ref>` |
| Site | `site list`, `site search <query>`, `site info <name>`, `site recommend [--days <n>]`, `site update`, `site run <name> [args...]`, `site <name> [args...]` |
| Debug | `network requests\|route\|unroute\|clear`, `console [--clear]`, `errors [--clear]`, `trace start\|events\|body\|stop\|status`, `cookies [--filter <str>]`, `source grep <pattern>` |
| Config | `config [list]`, `config get update-interval`, `config set update-interval <duration>`, `config unset update-interval` |
| Process / misc | `daemon start\|status\|stop\|shutdown`, `daemon --foreground\|run [daemon opts]`, `status`, `guide`, `star` |

`--tab <id>` (the short ID printed by `open`) is required by the navigation, observe,
interact, frame/dialog and debug commands above — **except `trace`**, whose `--tab` is
optional; `open --tab` is also optional (omit to open a new tab, pass it to reuse an
existing tab); and `eval` takes either `--tab <id>` or `--domain <host>`. It is **not**
required for the `tab` group, the `site` group, `daemon`, `config`, `guide`, `star` or `status`.

Every command except `guide` and `star` (which print plain text only and ignore `--json`)
supports `--json` output; `--jq <expr>` is **only supported on `site` commands**
(and implies `--json`). Passing `--jq` to any other command fails with an explicit error
(`--jq 仅支持 site 命令（当前命令: ...）`) and a non-zero exit code. Within the `site`
group, `--jq` actually applies to `site <name>`, `site run` and `site recommend`;
`site list/info/search/update` accept `--jq` without error but do not apply the filter.

`snap` refs are 0-based (output looks like `button [ref=0]`) and can be passed as `@0`
or `0`. `snap -c/--compact` omits the `<tag>` suffix and shortens text/name truncation
from 120/80 to 80/50 characters (it does not remove empty structural nodes).
`network requests` filters by its positional argument (e.g.
`bb-browser network requests "api" --tab 8c08`); on the CLI side, global `--filter` /
`--limit` are read only by `cookies` and `trace events` (the daemon supports `filter`/`limit`
for `network` / `console` / `errors`, but the CLI does not forward them yet).

In text mode, `network requests --with-body` previews only the first 200 characters of each
request/response body; longer bodies print
`…（已截断，共 N 字符，用 --json 查看完整内容）`. Add `--json` for the complete body.

```bash
bb-browser site xueqiu/hot-stock 5 --jq '.items[] | {name, changePercent}'
# {"name":"云天化","changePercent":"2.08%"}
# {"name":"东芯股份","changePercent":"-7.60%"}

bb-browser site info xueqiu/stock   # view adapter args, example, domain
```

`dialog` is arm-first: run it before triggering the dialog, and the armed handler
answers the next one. If a dialog is already open when the command runs, that
pending dialog is handled right away instead of waiting for another one. The
handler is not cleared after it fires — subsequent dialogs keep being handled the same
way until a later `dialog` command overrides it. The optional `[text]` for `accept` is
only used for `prompt` dialogs.

`check` / `uncheck` toggle state via real page events (native `input[type=checkbox|radio]`
and ARIA widgets with `aria-checked` go through `click()`; non-`input` custom elements with a
boolean `.checked` property fall back to assignment plus `input`/`change` events; unchecking a
radio clears `.checked` directly), then read back `checked` / `aria-checked` (polled every
50ms for up to ~800ms to let React-style async updates settle). If the element is not a
checkable control (e.g. a text input or plain button), or the state does not reach the target
value within the window (controlled input snapping back, `disabled`, or the node being replaced
on re-render), the command fails with an error and a non-zero exit code; this also applies
with `--json`, so it never silently reports success.

`upload` supports snapshot refs, CSS selectors, or `-s/--selector`. A `<label>` or
container wrapping an `input[type=file]` is auto-resolved to that file input. When a CSS
selector matches multiple elements, **index 0 is used by default and a warning is printed to
stderr**; use `--nth <index>` (0-based, default 0) to pick another match — an out-of-range
index fails with an error. `--nth` can only be used with a CSS selector, never with a
snapshot ref.

`eval` additionally supports:
- `--args <json>` — pass JSON as the script's first argument (inside the wrapper function).
- `--timeout <ms>` — per-`eval` execution timeout, default 30000ms, overridable via the
  `BB_BROWSER_TIMEOUT` environment variable; valid range is 0–2147483647 (signed 32-bit
  ceiling). Timeout errors report the effective limit, how to raise it, and warn that the
  script may still be running in the page with partial side effects, so inspect page state
  before retrying.
- `--scoped` — run in an isolated function scope: top-level `const`/`let`/`class`/`var` do
  not persist in the page and the same names can be declared again (works together with
  `--args`, Promises and expression return values). By default `eval` shares the page's
  top-level scope in the tab, so top-level `const`/`let`/`class` declarations persist and
  re-declaring an identifier throws `SyntaxError` (the error output includes a hint);
  wrapping in an IIFE also isolates declarations.
- After `frame <selector>` switches to a same-origin iframe, subsequent `eval` runs in that
  iframe's document context (`document` points to the iframe document); `frame main` returns
  to the top document. If the iframe navigated or was removed, `eval` errors and tells you to
  re-run `frame` or `frame main`.
- `click` installs its landing probe in the ref's own document window (via `rootChain`), so
  refs inside same-origin iframes are covered too.

### `eval` return values

`eval` returns JSON-safe data. Plain JSON values (strings, numbers, booleans,
`null`, plain objects/arrays) are returned as-is. Values that cannot be
represented in JSON are wrapped in an envelope instead of leaking the raw CDP
description object:

```json
{ "type": "undefined | nan | infinity | negative_infinity | negative_zero | bigint | function | symbol | date | regexp | map | set | reference", "description": "<human-readable>", "unserializableValue": "<raw value, when reported>" }
```

| Expression | `result` |
|---|---|
| `undefined` | `{ "type": "undefined", "description": "undefined" }` |
| `NaN` | `{ "type": "nan", "description": "NaN", "unserializableValue": "NaN" }` |
| `Infinity` | `{ "type": "infinity", "description": "Infinity", "unserializableValue": "Infinity" }` |
| `-Infinity` | `{ "type": "negative_infinity", "description": "-Infinity", "unserializableValue": "-Infinity" }` |
| `-0` | `{ "type": "negative_zero", "description": "-0", "unserializableValue": "-0" }` |
| `10n` (bigint) | `{ "type": "bigint", "description": "10n", "unserializableValue": "10n" }` |
| `(function foo(){})` | `{ "type": "function", "description": "function foo() {}" }` |
| `Symbol('s')` | `{ "type": "symbol", "description": "Symbol(s)" }` |
| `new Date()`, `/re/`, `new Map()`, `new Set()` | `{ "type": "date" \| "regexp" \| "map" \| "set", "description": "<desc>" }` |

Known limitation: nested unserializable values (e.g. `{ a: 10n }`) still trip
Chrome's `Object couldn't be returned by value` check and surface as an error;
this is not handled by a second evaluation round.

### Bot-challenge / interstitial warning

When `open`, `goto`, `eval` (including `--domain`), `snap`, or `get` detects a common
bot-challenge interstitial such as Cloudflare / Turnstile, it attaches a warning to the
response's `result.warning` without changing success/failure. Text mode prints
`提示：...` to stderr; `--json` keeps `result.warning` and writes nothing to stderr.
The check is read-only: it never identifies or bypasses a CAPTCHA. Because `open` / `goto`
return before the page may have finished loading, detection is best-effort. When you see
the warning, treat page text/DOM as a challenge page rather than content: inspect the page
title/URL, complete the check manually, slow down, or use the site's official API.

## Daemon configuration

The daemon binds to `127.0.0.1:19824` by default. You can customize the host with `--host`:

```bash
bb-browser daemon --host 127.0.0.1    # IPv4 only (fix macOS IPv6 issues)
bb-browser daemon --host 0.0.0.0      # listen on all interfaces (for Tailscale / ZeroTier remote access)
```

If port 19824 is already in use and `--port` was not passed explicitly, the daemon
falls back through the next ports (up to 10 attempts, then OS-assigned) and writes
the actual address to `~/.bb-browser/daemon.json`; an explicit `--port` never moves.

If your shell or sandbox kills background child processes when a command exits
(for example Windows Job Objects with `KILL_ON_JOB_CLOSE`), keep the daemon in
the foreground from a long-lived terminal or process manager instead:

```bash
bb-browser daemon --foreground --host 127.0.0.1   # logs to the terminal
bb-browser daemon run --host 127.0.0.1            # same, explicit subcommand
```

### Connecting to Chrome on another machine (WSL2 / containers / remote)

Only Chrome on the local `127.0.0.1` is discovered by default. To drive a
browser elsewhere — typically Chrome on the Windows side while bb-browser runs
inside WSL2 — pass the CDP host explicitly:

```bash
bb-browser --cdp-host 172.20.144.1 --port 9222 open https://example.com
```

- An explicit `--cdp-host` wins over `BB_BROWSER_CDP_URL`.
- Unreachable `--cdp-host` is a hard failure; it never falls back to a local
  browser (that would silently drive the wrong one). `--port` alone keeps the
  old "probe, then fall back" behaviour.
- A non-loopback host prints one warning to stderr: whoever can reach that host
  can drive this browser.
- The remote Chrome needs `--remote-debugging-port=9222
  --remote-debugging-address=0.0.0.0` plus a firewall rule (on WSL2, forward
  with `netsh interface portproxy` if the subnet is not routed).

### Where Chrome comes from

The daemon launches a browser for you. Order: system Chrome / Edge / Brave →
a previously downloaded Chrome for Testing (`~/.bb-browser/browser/`) → a fresh
Chrome for Testing download.

Downloading works on Windows, macOS and Linux. Extraction needs no host `unzip`
on Windows (the archive is inflated in-process); macOS and Linux still use the
system `unzip`, because that is what restores the bundle's symlinks and exec
bits. To turn all of that off and attach to your own browser instead, use
`--no-chrome` (or `BB_BROWSER_NO_CHROME=1`) together with `BB_BROWSER_CDP_URL` /
`--cdp-host`.

### Hub mode security

When the daemon runs with `--hub`, anyone who can reach the Hub can invoke the
`browser` clip. Remote callers get an allowlist of the commands registered on the
`browser` clip (navigation, observation, interaction, tabs, frames, dialogs,
stream) — `eval`, `cookies`, `source`, `network`, `trace`, `console`, `errors`,
`upload` and `download` are refused. `site_*` commands are allowlisted in
`security.ts`, but `hub-bridge.ts` filters the `site` group out of `BROWSER_COMMANDS`
(only non-site commands plus stream are registered). Three environment variables adjust
that policy (see [SECURITY.md](SECURITY.md)):

| Variable | Default | Effect |
|---|---|---|
| `BB_ALLOW_SENSITIVE_REMOTE` | unset (deny) | `1` re-enables `eval`, `cookies`, `source`, `network`, `trace`, `console`, `errors`, `upload` and `download` for remote callers. They stay available to the local CLI regardless. |
| `BB_ALLOW_PRIVATE_NETWORK_REMOTE` | unset (deny) | `1` lets remote callers navigate to loopback / RFC1918 hosts. |
| `BB_CLIP_TOKEN` (or `PINIX_CLIP_TOKEN`) | unset | When set, the clip registers as `tokenProtected` and every remote invoke must carry this token. The Hub only forwards it — verification happens here. The clip data read/write path cannot carry the token yet (`DataCommand` has no `clip_token` field); with a token set, data commands are refused with a diagnosable error instead of being passed through. With no token set, data I/O runs ungated. |

Remote callers are also limited to `http:`, `https:` and `about:blank` URLs and
kept off loopback / private networks; `file://` stays available to the local CLI
only.

## Architecture

```
AI Agent (Claude Code, Codex, Cursor, etc.)
       │ CLI (HTTP)
       ▼
bb-browser CLI ──HTTP──▶ Daemon ──controlConn CDP──▶ Your Real Browser
                           │
                    ┌──────┴──────┐
                    │ Per-tab     │
                    │ event cache │
                    │ (network,   │
                    │  console,   │
                    │  errors)    │
                    └─────────────┘
                           │ --hub mode (optional)
                           ├──▶ Pinix Hub ──▶ Clip Web UI
                           └──▶ Streamer (bb-viewer) ──captureConn + inputConn CDP──▶ Browser
                                        └── WebRTC video + DataChannel ──▶ Clip Web UI
```

## Privacy & security

- [PRIVACY.md](PRIVACY.md) — what is held in memory, what touches disk, what never leaves the machine.
- [SECURITY.md](SECURITY.md) — threat model, the Hub allowlist, and the operator hardening checklist.

## License

[MIT](LICENSE)
