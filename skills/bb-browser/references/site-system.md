# Site 系统 — 把任何网站变成命令行 API

## 核心概念

Site 系统通过 adapter（适配器）将网站功能 CLI 化。每个 adapter 是一个 JS 文件，在用户真实浏览器中执行，复用登录态，返回结构化 JSON。

`site` 命令不需要 `--tab`（可显式传 `--tab <tabId>` 指定目标 tab）。目录与元信息查询（`site list` / `site search` / `site info` / `site recommend` / `site update`）**直接读取本地 adapter 文件，不启动本地 daemon 或 Chrome**，可完全离线查看本地与已拉取的社区目录。当前实测：`bb-browser site list --json` 返回 **50 个平台 / 146 条记录**（2026-12-23），其中包含 `twitter/_helper`、`xueqiu/_helper` 两个内部 helper 模块（由运行器自动前置加载，不能单独运行），即 144 条可运行命令。具体数量和列表以 `bb-browser site list` 实际输出为准。

<!-- 证据来源：packages/daemon/src/site-adapter.ts:192-254 parseSiteMeta / :259-293 scanSites+getAllSites；packages/cli/src/commands/site.ts:247-334 -->

## 命令速查

```bash
# 列出所有可用 adapter（按平台分组）
bb-browser site list

# 搜索 adapter（模糊匹配名称、描述、域名）
bb-browser site search <query>

# 查看 adapter 参数、示例、域名、只读标记
bb-browser site info <name>

# 基于最近浏览历史推荐 adapter（默认最近 30 天，可用 --days <n>）
bb-browser site recommend [--days <n>]

# 运行 adapter（简写，推荐）
bb-browser site <name> [args...]

# 运行 adapter（完整写法）
bb-browser site run <name> [args...]

# 更新社区 adapter 库（从 github.com/ID-VerNe/bb-sites 拉取，可用 BB_SITES_REPO 覆盖）
bb-browser site update

# 查看 adapter 开发指南（只打印步骤摘要）
bb-browser guide
```

> 注意：`--jq` 现已通过统一的 `emitSiteOutput` 在**所有 `site` 子命令**（`site list` / `site search` / `site info` / `site recommend` / `site update` / `site <adapter>` / `site run`）上生效；其它非 `site` 命令带 `--jq` 会报错 `--jq 仅支持 site 命令`。运行 adapter 时还可加 `--raw-envelope` 保留原始 `__pinix_site_result` carrier 元数据（默认自动解包 `data`）。

## 参数传递

adapter 参数解析在 `packages/cli/src/site-args.ts`（`parseSiteArgs`）：声明在 `@meta.args` 里的 `--flag value` / `--flag=value` 作为命名参数；其余位置参数按 `@meta.args` 声明顺序依次填充；`--jq` / `--tab` / `--days` 等 CLI 全局 flag 及其值会被跳过，不会污染位置参数。完整的 `CLI_VALUE_FLAGS` 清单（`site-args.ts:28-46`）为：`jq, id, tab, port, cdp-host, days, depth, selector, domain, args, since, method, status, type, filter, limit, request-id`（**不含** `timeout`、`wait-for`、`nth`）。未声明的未知 `--flag` 本身被忽略，但其后的下一个 token 不会作为该 flag 的值被消耗，而是落入位置参数（`site-args.ts:81-86`、`site-args.test.ts:63-65`）；短 flag（`-i` / `-c` / `-h` 等）同样被忽略（`site-args.ts:88`）。

```bash
# 位置参数（按 adapter 定义的参数顺序）
bb-browser site reddit/thread https://www.reddit.com/r/LocalLLaMA/comments/...

# 命名参数（--flag value 或 --flag=value 格式）
bb-browser site github/pr-create ID-VerNe/bb-sites --title "feat: ..." --head "user:branch"

# 混合使用
bb-browser site twitter/search "AI agent" --count 20
```

<!-- 证据来源：packages/cli/src/site-args.ts:28-131 CLI_VALUE_FLAGS / parseSiteArgs / parseFlagPairs / sliceAfter -->

## Adapter 目录与优先级

```
~/.bb-browser/           # 可用环境变量 BB_BROWSER_HOME 覆盖
├── sites/               # 私有 adapter（优先级高，覆盖同名社区 adapter）
│   └── platform/
│       └── command.js
└── bb-sites/            # 社区 adapter（通过 bb-browser site update 拉取）
    └── platform/
        └── command.js
```

私有 adapter 优先于社区同名 adapter：`getAllSites()` 先扫描社区目录再扫描私有目录，同名以私有为准（`packages/daemon/src/site-adapter.ts:284-293`、`packages/cli/src/commands/site.ts:225-234`）。

<!-- 证据来源：packages/cli/src/commands/site.ts:35-37 BB_DIR/LOCAL_SITES_DIR/COMMUNITY_SITES_DIR；packages/daemon/src/site-adapter.ts:18-20 同构常量 -->

## 自动 Tab 管理

运行 adapter 时，daemon 的 `executeSiteAdapter`（`packages/daemon/src/site-adapter.ts:333-507`，tab 选择与就绪等待在 `:377-465`）自动处理 tab：

1. 如果指定了 `--tab <tabId>`，直接使用该 tab，并等待页面就绪
2. 否则，根据 adapter 的 `domain` 字段查找已打开的匹配 tab（要求协议为 http/https 且地址匹配；命中但仍在加载时最多给 1 秒 grace 等待）
3. 如果没有匹配的 tab，自动新建后台 tab，URL 为 `https://<domain><startPath>`（`startPath` 未声明时就是 `https://<domain>/`），然后轮询等待页面就绪
4. 若 adapter 未声明 `domain`，使用当前/第一个页面

就绪判定：URL 为 http(s) 且 `document.readyState === "complete"`；默认超时 15 秒（`SITE_READY_TIMEOUT_MS = 15_000`，每 200ms 轮询一次），可用环境变量 `BB_SITE_READY_TIMEOUT_MS` 覆盖。超过超时仍未就绪时报错，并关闭为本次运行新建的 tab。

域名匹配规则（`matchTabOrigin`，`site-adapter.ts:299-311`）：协议必须是 http/https；若 `domain` 带显式端口则要求 `host` 完全一致，否则为精确匹配或子域名匹配（如 `x.com` 匹配 `api.x.com`），不区分大小写。

OpenClaw 路径（`--openclaw`）支持 `--tab <id>` 精准匹配 OpenClaw 标签页；新建 tab 时通过 `ocWaitForTabReady` 轮询 `document.readyState` 与 `location.href` 等待页面就绪（默认超时 10 秒、200ms 轮询，不再固定等待 3 秒）。

<!-- 证据来源：packages/daemon/src/site-adapter.ts:63-80 常量与 siteReadyTimeoutMs()、:333-507 executeSiteAdapter()、:299-311 matchTabOrigin() -->

## 错误处理与登录提示

adapter 返回 `{error: "...", hint: "..."}` 时：
- **adapter 自带的 `hint` 优先**（只要是非空字符串就直接使用，不会覆盖为通用登录提示）；
- 仅当 adapter 未提供 `hint` 时，系统用正则 `/401|403|unauthorized|forbidden|not.?logged|login.?required|sign.?in|auth/i` 检测 `error` 是否属于登录/鉴权错误，命中则生成提示：`Please log in to https://<domain> in your browser first, then retry.`（OpenClaw 路径下替换为 `in your OpenClaw browser`）。

```bash
# 错误示例（adapter 返回 {error: 'HTTP 401'} 且未提供 hint 时）
[error] site twitter/search: HTTP 401
  Hint: Please log in to https://x.com in your browser first, then retry.
  Report: gh issue create --repo ID-VerNe/bb-sites --title "[twitter/search] ..."
     or: bb-browser site github/issue-create ID-VerNe/bb-sites --title "[twitter/search] ..."
```

调用的 adapter 返回 `{error: ...}` 时 CLI 以退出码 1 结束；带 `--json` 时输出 `{ "error": { "message": ... }, "hint": ..., "action": ..., "reportHint": ... }`。

<!-- 证据来源：packages/cli/src/site-errors.ts:22-46 AUTH_ERROR_RE 与 resolveSiteErrorHint()；packages/cli/src/commands/site.ts:1085-1101 错误输出 -->

## 平台分类示例

<!-- 具体 adapter / 平台数量以 `bb-browser site list` 实际输出为准，下表仅为示例分类，不是全量清单；2026-12-23 `site list --json` 实测 50 平台 / 146 条记录（含 2 个 _helper） -->

### 搜索引擎

| 平台 | 命令示例 | 说明 |
|------|---------|------|
| Google | `site google/search "query"` | 搜索 |
| Baidu | `site baidu/search "query"` | 百度搜索 |
| Bing | `site bing/search "query"` | 必应搜索 |
| DuckDuckGo | `site duckduckgo/search "query"` | DuckDuckGo 搜索 |
| Sogou WeChat | `site sogou/weixin "query"` | 搜狗微信文章搜索 |

### 社交媒体

| 平台 | 命令示例 | 说明 |
|------|---------|------|
| Twitter/X | `site twitter/search "query"` | 搜索推文 |
| Twitter/X | `site twitter/user <handle>` | 用户信息 |
| Reddit | `site reddit/thread <url>` | 帖子详情 |
| Reddit | `site reddit/search "query"` | 搜索 |
| Weibo | `site weibo/hot` | 微博热搜 |
| Weibo（移动端） | `site m_weibo/search "query"` | 微博搜索（m.weibo.cn） |
| Xiaohongshu | `site xiaohongshu/search "query"` | 小红书搜索 |
| Jike | `site jike/feed` | 即刻动态 |
| LinkedIn | `site linkedin/search "query"` | 搜索 |
| LinkedIn | `site linkedin/profile <username>` | 个人资料 |
| Hupu | `site hupu/hot` | 虎扑热帖 |

### 新闻资讯

| 平台 | 命令示例 | 说明 |
|------|---------|------|
| BBC | `site bbc/news` | BBC 头条（RSS）；也可传搜索词 |
| Reuters | `site reuters/search "query"` | 路透社搜索 |
| 36kr | `site 36kr/newsflash` | 36氪快讯 |
| Toutiao | `site toutiao/hot` | 今日头条热榜 |
| Eastmoney | `site eastmoney/news` | 东方财富新闻（可选 count） |

### 技术开发

| 平台 | 命令示例 | 说明 |
|------|---------|------|
| GitHub | `site github/repo <owner/repo>` | 仓库信息 |
| GitHub | `site github/issues <owner/repo>` | Issue 列表 |
| GitHub | `site github/pr-create <repo> --title "..." --head "user:branch"` | 创建 PR |
| StackOverflow | `site stackoverflow/search "query"` | 搜索 |
| HackerNews | `site hackernews/top` | 热门帖子 |
| CSDN | `site csdn/search "query"` | CSDN 搜索 |
| cnblogs | `site cnblogs/search "query"` | 博客园搜索 |
| V2EX | `site v2ex/hot` | V2EX 热帖 |
| Dev.to | `site devto/search "query"` | Dev.to 搜索 |
| npm | `site npm/search "query"` | npm 包搜索 |
| PyPI | `site pypi/package <name>` | PyPI 包信息 |
| arXiv | `site arxiv/search "query"` | 论文搜索 |

### 视频平台

| 平台 | 命令示例 | 说明 |
|------|---------|------|
| YouTube | `site youtube/search "query"` | 搜索视频 |
| YouTube | `site youtube/transcript [lang]` 或 `--lang <code>` | 获取字幕（须先处于视频播放页对应的 tab，可用 `--tab <id>` 指定；位置参数 `[lang]` 与命名参数 `--lang <code>` 均可） |
| Bilibili | `site bilibili/search "query"` | B站搜索 |
| Bilibili | `site bilibili/popular` | B站热门 |

### 影音娱乐

| 平台 | 命令示例 | 说明 |
|------|---------|------|
| Douban | `site douban/movie <subject_id>` | 豆瓣电影详情（传豆瓣条目 ID，如 `1292052`） |
| Douban | `site douban/top250` | 豆瓣 Top250 |
| IMDb | `site imdb/search "query"` | IMDb 搜索 |
| Genius | `site genius/search "query"` | 歌词搜索 |
| Qidian | `site qidian/search "query"` | 起点小说搜索 |

### 财经股票

| 平台 | 命令示例 | 说明 |
|------|---------|------|
| Eastmoney | `site eastmoney/stock "茅台"` | 股票查询 |
| Yahoo Finance | `site yahoo-finance/quote <symbol>` | 股票行情（如 `AAPL`） |

### 求职招聘

| 平台 | 命令示例 | 说明 |
|------|---------|------|
| BOSS Zhipin | `site boss/search "query"` | BOSS 直聘搜索 |
| BOSS Zhipin | `site boss/detail <securityId>` | 职位详情（传 boss/search 返回的 securityId） |

### 知识百科

| 平台 | 命令示例 | 说明 |
|------|---------|------|
| Wikipedia | `site wikipedia/search "query"` | 维基百科搜索 |
| Wikipedia | `site wikipedia/summary "topic"` | 摘要 |
| Zhihu | `site zhihu/hot` | 知乎热榜 |
| Zhihu | `site zhihu/question <id>` | 问题详情（传问题数字 ID） |
| Open Library | `site openlibrary/search "query"` | 图书搜索 |

### 消费购物

| 平台 | 命令示例 | 说明 |
|------|---------|------|
| SMZDM | `site smzdm/search "query"` | 什么值得买搜索 |

### 实用工具

| 平台 | 命令示例 | 说明 |
|------|---------|------|
| Youdao | `site youdao/translate "text"` | 有道翻译 |
| GSMArena | `site gsmarena/search "phone"` | 手机参数 |
| Product Hunt | `site producthunt/today` | 今日热门产品 |
| Ctrip | `site ctrip/search "destination"` | 携程搜索 |

## 常用场景示例

### 信息检索

```bash
# 搜索技术话题
bb-browser site twitter/search "Claude Code"
bb-browser site reddit/search "local LLM"
bb-browser site hackernews/top

# 查看热榜
bb-browser site zhihu/hot
bb-browser site weibo/hot
bb-browser site v2ex/hot

# 查询股票
bb-browser site eastmoney/stock "茅台"
```

### 开发辅助

```bash
# GitHub 操作
bb-browser site github/repo ID-VerNe/bb-browser
bb-browser site github/issues owner/repo

# 查包信息
bb-browser site npm/search bb-browser
bb-browser site pypi/package requests

# 搜索技术问题
bb-browser site stackoverflow/search "async await error handling"
```

### 内容获取

```bash
# 获取 YouTube 字幕（先保证有对应视频页的 tab）
bb-browser site youtube/transcript --tab <tabId>

# 获取 Reddit 帖子完整内容
bb-browser site reddit/thread https://www.reddit.com/r/LocalLLaMA/comments/...

# 论文搜索
bb-browser site arxiv/search "transformer attention mechanism"
```

## 与 --json / --jq / --raw-envelope 配合

所有 `site` 子命令都支持 `--json` 与 `--jq`（`--jq` 隐含 `--json`）：
- 目录/元信息子命令（`site list` / `site search` / `site info` / `site recommend` / `site update`）在 `--json` 下直接输出顶层数组或对象；
- 运行 adapter（`site <name>` / `site run`）在 `--json` 下输出 `{"result": <adapter 返回值>}`；若需保留原始 `__pinix_site_result` carrier 元数据而不自动解包 `data`，加 `--raw-envelope`。

```bash
bb-browser site zhihu/hot --json
bb-browser site twitter/search "AI" --json
bb-browser site twitter/search "AI" --raw-envelope --json

# --jq 对任意 site 子命令的数据应用内置 jq 过滤
bb-browser site xueqiu/hot-stock 5 --jq '.items[] | {name, changePercent}'
bb-browser site list --jq '.[] | select(.domain | contains("github")) | .name'
bb-browser site reddit/hot --jq '.posts[:5] | length'
```

内置 `--jq` 支持的语法：`.field`、`.[]`、`.[0]`、`.[-1]`、切片 `.[0:5]` / `.[:5]` / `.[2:]`、对象构造 `{a, b: .c}`、管道 `|`、`length`、`keys`、`contains("text")`、`select(.x == 1 | != | < | <= | > | >=)` 以及 `select(.name | contains("text"))`。需要更复杂的完整 jq 语法时，改用管道：`bb-browser site ... --json | jq '...'`。非 site 命令带 `--jq` 会报 `--jq 仅支持 site 命令（当前命令: ...）` 并以退出码 1 结束。

## 更多信息

- 创建自定义 adapter：参见 [adapter-development.md](adapter-development.md)
- 社区 adapter 仓库：https://github.com/ID-VerNe/bb-sites
