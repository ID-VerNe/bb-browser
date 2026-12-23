---
name: bb-browser-openclaw
description: Turn any website into a CLI command. 50 platforms (run `bb-browser site list` for the current list) — Twitter, Reddit, GitHub, YouTube, Zhihu, Bilibili, Weibo, and more. Uses OpenClaw's browser directly, no separate browser setup needed.
requires:
  bins: bb-browser
allowed-tools: Bash(bb-browser:*)
---

# bb-browser sites — The web as CLI

50 platforms (2026-12-23 实测 `bb-browser site list --json`：50 个平台 / 146 条记录，含 `twitter/_helper`、`xueqiu/_helper` 两个内部 helper；以 `bb-browser site list` 为准). One-liner structured data from any website using your login state.

**Use `--openclaw` to run site adapters through OpenClaw's browser** (via `npx openclaw browser ...`, see `packages/cli/src/openclaw-bridge.ts`). With `--openclaw`, CDP discovery also prefers OpenClaw's browser before launching a managed local browser, so no separate browser setup is needed. Note: the CLI still ensures the local daemon is running (auto-started if needed) to read adapter metadata (`site_info`), but the adapter JS itself executes in OpenClaw's browser tabs.

## Quick Start

```bash
# First time: pull community adapters
bb-browser site update

# See what's available
bb-browser site list

# See which adapters match your browsing habits
bb-browser site recommend

# Run any adapter via OpenClaw's browser
bb-browser site reddit/hot --openclaw
bb-browser site hackernews/top 5 --openclaw
bb-browser site v2ex/hot --openclaw
```

## IMPORTANT: Always use --openclaw for adapter execution

Every `bb-browser site <adapter>` / `bb-browser site run <adapter>` command MUST include `--openclaw` to run through OpenClaw's browser instead of the local daemon/Chrome:

```bash
# Correct
bb-browser site twitter/search "AI agent" --openclaw
bb-browser site zhihu/hot 10 --openclaw --json
bb-browser site xueqiu/hot-stock 5 --openclaw --jq '.items[] | {name, changePercent}'

# Wrong (runs through the local daemon/Chrome, not OpenClaw)
bb-browser site twitter/search "AI agent"
```

> 说明：
> - `site list` / `site search` / `site info` / `site recommend` / `site update` 管理元信息与本地库，不需要 `--openclaw`（若 daemon 尚未启动、且希望避免拉起本地浏览器，也可加 `--openclaw` 让 CDP 发现优先复用 OpenClaw）。
> - 在 `--openclaw` 执行路径下，adapter 会优先复用 OpenClaw 浏览器里域名匹配的已有 tab；没有时新开 `https://<domain><startPath>` 并固定等待 3 秒（`packages/cli/src/commands/site.ts:937-1026`，等待在 L983），且不会使用 `--tab` 参数。
> - 已知限制：`--openclaw` 路径当前不会自动前置注入同目录的 `_helper.js`（对比 daemon 路径 `packages/daemon/src/site-adapter.ts:470-478`）。依赖 `twitter/_helper.js` 的 7 个 adapter（`twitter/bookmarks`、`twitter/following`、`twitter/for_you`、`twitter/notifications`、`twitter/thread`、`twitter/tweets`、`twitter/user`）和依赖 `xueqiu/_helper.js` 的 3 个 adapter（`xueqiu/feed`、`xueqiu/hot`、`xueqiu/search`）在 `--openclaw` 下会因缺少 helper 函数而失败，请改用本地 daemon 模式运行。

## Data Extraction (most common use)

```bash
# Social media
bb-browser site twitter/search "OpenClaw" --openclaw
bb-browser site twitter/thread <tweet-id-or-url> --openclaw
bb-browser site reddit/thread <post-url> --openclaw
bb-browser site weibo/hot --openclaw
bb-browser site xiaohongshu/search "query" --openclaw

# Developer
bb-browser site github/repo owner/repo --openclaw
bb-browser site github/issues owner/repo --openclaw
bb-browser site hackernews/top 10 --openclaw
bb-browser site stackoverflow/search "async await" --openclaw
bb-browser site arxiv/search "transformer" --openclaw

# Finance
bb-browser site xueqiu/stock SH600519 --openclaw
bb-browser site xueqiu/hot-stock 5 --openclaw
bb-browser site eastmoney/stock "茅台" --openclaw

# News & Knowledge
bb-browser site zhihu/hot --openclaw
bb-browser site 36kr/newsflash --openclaw
bb-browser site wikipedia/summary "Python" --openclaw

# Video
bb-browser site youtube/transcript --openclaw
bb-browser site bilibili/search "query" --openclaw
```

> `youtube/transcript` 不接受视频 ID 参数（其参数仅有可选的 `lang`），会从当前 tab 的 `location.href` 解析视频 ID，且要求 OpenClaw 浏览器里已打开对应的 YouTube 视频播放页（否则返回 `Not on a video page`）。`site list --json` 里每个 adapter 的参数以 `bb-browser site info <name>` 为准。

## Filtering with --jq

Use `--jq` to extract specific fields (no need for `--json`, it's implied):

```bash
# Just stock names
bb-browser site xueqiu/hot-stock 5 --openclaw --jq '.items[].name'

# Specific fields as objects
bb-browser site xueqiu/hot-stock 5 --openclaw --jq '.items[] | {name, changePercent, heat}'

# Filter results
bb-browser site reddit/hot --openclaw --jq '.posts[] | {title, score}'
```

## View adapter details

```bash
# Check what args an adapter takes
bb-browser site info xueqiu/stock

# Search adapters by keyword
bb-browser site search reddit
```

## Login State

Adapters run inside OpenClaw's browser tabs. If a site requires login:

1. The adapter will return an error like `{"error": "HTTP 401", "hint": "Not logged in?"}`
2. Log in to the site in OpenClaw's browser:
   ```bash
   openclaw browser open https://twitter.com
   ```
3. Complete login manually in the browser window
4. Retry the command

When an adapter returns `{error}` without its own `hint`, bb-browser checks `error` against `/401|403|unauthorized|forbidden|not.?logged|login.?required|sign.?in|auth/i` and suggests: `Please log in to https://<domain> in your OpenClaw browser first, then retry.` An adapter-provided `hint` takes precedence.

## Creating New Adapters

Turn any website into a CLI command:

```bash
# Read the guide
bb-browser guide

# Or just tell me: "turn notion.so into a bb-browser adapter"
# I'll reverse-engineer the API, write the adapter, test it, and submit a PR.
```

## Sample platforms

> 仅为分类示例，不是全量清单；以 `bb-browser site list` 为准。

| Category | Platforms |
|----------|-----------|
| Search | Google, Baidu, Bing, DuckDuckGo, Sogou WeChat |
| Social | Twitter/X, Reddit, Weibo, Xiaohongshu, Jike, LinkedIn, Hupu |
| News | BBC, Reuters, 36kr, Toutiao, Eastmoney |
| Dev | GitHub, StackOverflow, HackerNews, CSDN, cnblogs, V2EX, Dev.to, npm, PyPI, arXiv |
| Video | YouTube, Bilibili |
| Entertainment | Douban, IMDb, Genius, Qidian |
| Finance | Xueqiu, Eastmoney, Yahoo Finance |
| Jobs | BOSS Zhipin, LinkedIn |
| Knowledge | Wikipedia, Zhihu, Open Library |
| Shopping | SMZDM |
| Tools | Youdao, GSMArena, Product Hunt, Ctrip |
