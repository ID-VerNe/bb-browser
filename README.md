<div align="center">

# bb-browser

### BadBoy Browser

**Your browser is the API. No keys. No bots. No scrapers.**

[![release](https://img.shields.io/github/v/release/ID-VerNe/bb-browser?color=CB3837)](https://github.com/ID-VerNe/bb-browser/releases)
[![Node.js](https://img.shields.io/badge/Node.js-18+-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![License](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[English](README.md) · [中文](README.zh-CN.md)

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
bb-browser site youtube/transcript VIDEO_ID      # full transcript
bb-browser site stackoverflow/search "async"     # search SO questions
```

**103 commands across 36 platforms.** All using your real browser's login state. [Full list →](https://github.com/epiral/bb-sites)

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

Registry publishing is blocked for this maintainer right now, so releases ship as
an attached npm tarball. Grab the latest tag from
[Releases](https://github.com/ID-VerNe/bb-browser/releases) and install it:

```bash
npm install -g https://github.com/ID-VerNe/bb-browser/releases/download/v2026.1202.102454/id-verne-bb-browser-2026.1202.102454.tgz
```

From source:

```bash
git clone https://github.com/ID-VerNe/bb-browser && cd bb-browser
pnpm install && pnpm build && npm link
```

### Use

```bash
bb-browser site update        # pull community adapters
bb-browser site recommend     # see which adapters match your browsing habits
bb-browser site zhihu/hot     # go
```

### OpenClaw (no extension needed)

If you use [OpenClaw](https://openclaw.ai), bb-browser runs directly through OpenClaw's built-in browser — no Chrome extension or daemon required:

```bash
bb-browser site reddit/hot --openclaw
bb-browser site xueqiu/hot-stock 5 --openclaw --jq '.items[] | {name, changePercent}'
```

Skill on ClawHub: [bb-browser-openclaw](https://clawhub.ai/yan5xu/bb-browser)

### MCP (Claude Code / Cursor)

bb-browser does **not** ship an MCP server — it was removed upstream before 0.14, and
the `--mcp` flag still documented in the upstream README does not exist
(upstream [#233](https://github.com/epiral/bb-browser/issues/233),
[#235](https://github.com/epiral/bb-browser/issues/235)). Agents drive it by running
the CLI, which needs no protocol layer:

```bash
bb-browser open https://example.com
bb-browser snap -i          # refs for the interactive elements
bb-browser click 3
```

## 36 platforms, 103 commands

Community-driven via [bb-sites](https://github.com/epiral/bb-sites). One JS file per command.

| Category | Platforms | Commands |
|----------|-----------|----------|
| **Search** | Google, Baidu, Bing, DuckDuckGo, Sogou WeChat | search |
| **Social** | Twitter/X, Reddit, Weibo, Xiaohongshu, Jike, LinkedIn, Hupu | search, feed, thread, user, notifications, hot |
| **News** | BBC, Reuters, 36kr, Toutiao, Eastmoney | headlines, search, newsflash, hot |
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
bb-browser site github search rag-framework
bb-browser site stackoverflow/search "RAG implementation"
bb-browser site zhihu/search "RAG"
bb-browser site 36kr/newsflash
```

Six platforms, six dimensions, structured JSON. Faster and broader than any human researcher.

## Also a full browser automation tool

```bash
bb-browser open https://example.com    # prints tabId, e.g. 8c08
bb-browser snap -i --tab 8c08          # accessibility tree
bb-browser click @3 --tab 8c08         # click element
bb-browser fill @5 "hello" --tab 8c08  # fill input
bb-browser upload @5 "./file.png" --tab 8c08   # upload file
bb-browser eval "document.title" --tab 8c08    # run JS
bb-browser eval "fetch('/api/me').then(r=>r.json())" --tab 8c08  # authenticated fetch
bb-browser network requests --with-body --json --tab 8c08        # capture traffic
bb-browser screenshot page.png --tab 8c08      # take screenshot
```

Every command except `open` / `tab` / `site` / `daemon` requires `--tab <id>` (the tabId printed by `open`). All commands support `--json` output and `--jq <expr>` for inline filtering.

```bash
bb-browser site xueqiu/hot-stock 5 --jq '.items[] | {name, changePercent}'
# {"name":"云天化","changePercent":"2.08%"}
# {"name":"东芯股份","changePercent":"-7.60%"}

bb-browser site info xueqiu/stock   # view adapter args, example, domain
```

## Daemon configuration

The daemon binds to `127.0.0.1:19824` by default. You can customize the host with `--host`:

```bash
bb-browser daemon --host 127.0.0.1    # IPv4 only (fix macOS IPv6 issues)
bb-browser daemon --host 0.0.0.0      # listen on all interfaces (for Tailscale / ZeroTier remote access)
```

### Hub mode security

When the daemon runs with `--hub`, anyone who can reach the Hub can invoke the
`browser` clip. Remote callers get an allowlist of commands (navigation,
observation, interaction, tabs, site adapters, stream) — `eval`, `cookies`,
`source`, `network`, `trace`, `console`, `errors` and `upload` are refused.
Three environment variables adjust that policy (see [SECURITY.md](SECURITY.md)):

| Variable | Default | Effect |
|---|---|---|
| `BB_ALLOW_SENSITIVE_REMOTE` | unset (deny) | `1` re-enables `eval`, `cookies`, `source`, `network`, `trace`, `console`, `errors` and `upload` for remote callers. They stay available to the local CLI regardless. |
| `BB_ALLOW_PRIVATE_NETWORK_REMOTE` | unset (deny) | `1` lets remote callers navigate to loopback / RFC1918 hosts. |
| `BB_CLIP_TOKEN` (or `PINIX_CLIP_TOKEN`) | unset | When set, the clip registers as `tokenProtected` and every remote invoke must carry this token. The Hub only forwards it — verification happens here. |

Remote callers are also limited to `http:`, `https:` and `about:blank` URLs and
kept off loopback / private networks; `file://` stays available to the local CLI
only.

## Architecture

```
AI Agent (Claude Code, Codex, Cursor, etc.)
       │ CLI or MCP (stdio)
       ▼
bb-browser CLI ──HTTP──▶ Daemon ──CDP WebSocket──▶ Your Real Browser
                           │
                    ┌──────┴──────┐
                    │ Per-tab     │
                    │ event cache │
                    │ (network,   │
                    │  console,   │
                    │  errors)    │
                    └─────────────┘
```

## License

[MIT](LICENSE)
