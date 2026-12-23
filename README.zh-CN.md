<div align="center">

# bb-browser

### 坏孩子浏览器 BadBoy Browser

**你的浏览器就是 API。不需要密钥，不需要爬虫，不需要模拟。**

[![npm](https://img.shields.io/npm/v/@id-verne/bb-browser?color=CB3837&logo=npm)](https://www.npmjs.com/package/@id-verne/bb-browser)
[![release](https://img.shields.io/github/v/release/ID-VerNe/bb-browser?color=CB3837)](https://github.com/ID-VerNe/bb-browser/releases)
[![Node.js](https://img.shields.io/badge/Node.js-18+-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![License](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[English](README.md) · [中文](README.zh-CN.md)

</div>

---

> **这是 [epiral/bb-browser](https://github.com/epiral/bb-browser) 的维护分支。**
> 上游自 2026-05-29 起零提交；本分支是其严格超集，并包含安全加固（见 [SECURITY.md](SECURITY.md)）。
> npm 上不带 scope 的 `bb-browser` 是无人维护的 0.14.2，**且受
> GHSA-mj8h-j29c-jjw9 影响，不要使用。**

你已经登录了微博、知乎、B站、小红书、Twitter、GitHub、LinkedIn — bb-browser 让 AI Agent **直接用你的登录态**。

```bash
bb-browser site twitter/search "AI agent"       # 搜索推文
bb-browser site zhihu/hot                        # 知乎热榜
bb-browser site arxiv/search "transformer"       # 搜论文
bb-browser site eastmoney/stock "茅台"            # 实时股票行情
bb-browser site boss/search "AI 工程师"           # 搜职位
bb-browser site wikipedia/summary "Python"       # 维基百科摘要
bb-browser site youtube/transcript VIDEO_ID      # YouTube 字幕全文
bb-browser site stackoverflow/search "async"     # 搜 StackOverflow
```

**50+ 平台、约 150 条命令** —— 具体列表与数量随 adapter 增减，以 `bb-browser site list`
当前输出为准（2026-12-08 实测：50 平台 / 145 命令，来源 `bb-browser site list --json`）。
全部用你真实浏览器的登录态。[社区 adapter →](https://github.com/ID-VerNe/bb-sites)

## 核心理念

互联网是为浏览器构建的。AI Agent 一直试图通过 API 访问它 — 但 99% 的网站不提供 API。

bb-browser 翻转了这个逻辑：**不是让网站适配机器，而是让机器使用人的界面。** adapter 在你的浏览器 tab 里跑 `eval`，用你的 Cookie 调 `fetch()`，或者直接调用页面的 webpack 模块。网站以为是你在操作。因为**就是你**。

| | Playwright / Selenium | 爬虫库 | bb-browser |
|---|---|---|---|
| 浏览器 | 无头、隔离环境 | 没有浏览器 | 你的真实 Chrome |
| 登录态 | 没有，要重新登录 | 偷 Cookie | 已经在了 |
| 反爬检测 | 容易被识别 | 猫鼠游戏 | 无法检测 — 它就是用户 |
| 复杂鉴权 | 无法复制 | 需要逆向 | 页面自己处理 |

## 快速开始

### 安装

```bash
npm install -g @id-verne/bb-browser
```

每次发布会同步推送到 npm，并在 [Releases](https://github.com/ID-VerNe/bb-browser/releases)
附上对应的 `.tgz` 离线包，所有已打 tag 的版本都带有附件。如需从 npm 拉取
历史版本，可运行 `npm pack @id-verne/bb-browser@<version>`；也可在源码克隆里
运行 `npm pack` 自行打包。

若某个 Release 缺失或附件丢失，可手动重跑 Publish 工作流并传入
`repair_tag=<tag>` 补回；该操作只修复既有 Release，不会发布新的 npm 版本，
也不会打新 tag。

从源码构建：

```bash
git clone https://github.com/ID-VerNe/bb-browser && cd bb-browser
pnpm install && pnpm build && npm link
```

**自动更新：** 通过 `npm install -g` 安装的 CLI 默认每 6 小时检查一次 npm registry
（`dist-tags.latest`，按配置的间隔缓存，后台进行，不阻塞命令）。可用
`bb-browser config set update-interval <duration>` 修改间隔（`30m`、`6h`、`1d`，
范围 1m–30d），`bb-browser config unset update-interval` 恢复默认，或通过环境变量
`BB_BROWSER_UPDATE_INTERVAL` 临时覆盖；`bb-browser config` 查看生效值与来源。发现新版本后会在后台
自动执行 `npm install -g --prefix <当前全局前缀> @id-verne/bb-browser@<版本>`，
无需手动升级；更新结果写入 `~/.bb-browser/auto-update.json` 和
`~/.bb-browser/auto-update.log`。源码构建 / `npm link` / pnpm 等非 npm 全局安装
不会自动更新，仍会打印手动升级提示。可用 `--no-auto-update` 或环境变量
`BB_BROWSER_NO_AUTO_UPDATE=1` 关闭（CI 环境默认关闭）。自动更新失败后 24h 内不重试，
与检查间隔无关。自动更新成功后会停止正在
运行的 daemon，下一条命令自动启动新版本。CLI 复用时若发现 daemon 未上报构建版本
或版本不一致，也会自动停止并重启（stderr 提示一次，`--json` 下静默）；同一构建内
协议不匹配仍不强制重启，首次复用会提示 `bb-browser daemon stop`。

### 使用

```bash
bb-browser site update        # 拉取社区适配器
bb-browser site recommend     # 看看哪些和你的浏览习惯匹配
bb-browser site zhihu/hot     # 开搞
```

### OpenClaw

如果你使用 [OpenClaw](https://openclaw.ai)，bb-browser 可以直接通过 OpenClaw 内置浏览器运行，不需要 daemon 或额外的浏览器配置：

```bash
bb-browser site reddit/hot --openclaw
bb-browser site xueqiu/hot-stock 5 --openclaw --jq '.items[] | {name, changePercent}'
```

ClawHub Skill: [bb-browser-openclaw](https://clawhub.ai/yan5xu/bb-browser)

### Agent 接入（Claude Code / Cursor）

bb-browser **不提供** MCP server —— 上游在 0.14 之前就已移除，上游 README 里仍在写的
`--mcp` 参数并不存在（上游 [#233](https://github.com/epiral/bb-browser/issues/233)、
[#235](https://github.com/epiral/bb-browser/issues/235)）。Agent 直接调 CLI 即可，不需要
协议层：

```bash
bb-browser open https://example.com
bb-browser snap -i          # 拿到可交互元素的 ref
bb-browser click 3
```

## 社区 site adapter

社区驱动，通过 [bb-sites](https://github.com/ID-VerNe/bb-sites) 维护。每个命令一个 JS
文件；以 `bb-browser site list` 为当前权威列表。下表为示例分类，不是全量清单。

| 类别 | 平台 | 命令 |
|------|------|------|
| **搜索引擎** | Google、百度、Bing、DuckDuckGo、搜狗微信 | search |
| **社交媒体** | Twitter/X、Reddit、微博、小红书、即刻、LinkedIn、虎扑 | search、feed、thread、user、notifications、hot |
| **新闻资讯** | BBC、Reuters、36氪、今日头条、东方财富 | headlines、search、newsflash、hot |
| **技术开发** | GitHub、StackOverflow、HackerNews、CSDN、博客园、V2EX、Dev.to、npm、PyPI、arXiv | search、issues、repo、top、thread、package |
| **视频平台** | YouTube、B站 | search、video、transcript、popular、comments、feed |
| **影音娱乐** | 豆瓣、IMDb、Genius、起点中文网 | movie、search、top250 |
| **财经股票** | 雪球、东方财富、Yahoo Finance | stock、hot-stock、feed、watchlist、search |
| **求职招聘** | BOSS直聘、LinkedIn | search、detail、profile |
| **知识百科** | Wikipedia、知乎、Open Library | search、summary、hot、question |
| **消费购物** | 什么值得买 | search |
| **实用工具** | 有道翻译、GSMArena、Product Hunt、携程 | translate、手机参数、热门产品 |

## 10 分钟，CLI 化任何网站

```bash
bb-browser guide    # 完整教程
```

跟你的 AI Agent 说：*「帮我把 XX 网站 CLI 化」*。它会读 guide，用 `network --with-body` 抓包逆向，写 adapter，测试，然后提 PR 到社区仓库。全程自动。

三种 adapter 复杂度：

| 层级 | 认证方式 | 代表 | 耗时 |
|------|----------|------|------|
| **Tier 1** | Cookie（直接 fetch） | Reddit、GitHub、V2EX | ~1 分钟 |
| **Tier 2** | Bearer + CSRF token | Twitter、知乎 | ~3 分钟 |
| **Tier 3** | Webpack 注入 / Pinia store | Twitter 搜索、小红书 | ~10 分钟 |

实测：**20 个 AI Agent 并发运行，每个独立逆向一个网站并产出可用的 adapter。** 将一个新网站纳入 Agent 可访问范围的边际成本趋近于零。

## 对 AI Agent 意味着什么

没有 bb-browser，AI Agent 的世界是：**文件系统 + 终端 + 少数有 API key 的服务。**

有了 bb-browser：**文件系统 + 终端 + 整个互联网。**

一个 Agent 现在可以在一分钟内：

```bash
# 跨平台调研任何话题
bb-browser site arxiv/search "retrieval augmented generation"
bb-browser site twitter/search "RAG"
bb-browser site devto/search "RAG"
bb-browser site stackoverflow/search "RAG implementation"
bb-browser site zhihu/search "RAG"
bb-browser site 36kr/newsflash
```

六个平台，六个维度，结构化 JSON。比任何人类研究员都快、都广。

## 同时也是完整的浏览器自动化工具

```bash
bb-browser open https://example.com    # 输出 tabId，如 8c08
bb-browser goto https://example.com/next --tab 8c08   # 在当前 tab 导航（保持上下文）
bb-browser snap -i --tab 8c08          # 可访问性树
bb-browser click @3 --tab 8c08         # 点击元素
bb-browser fill @5 "hello" --tab 8c08  # 填写输入框
bb-browser upload @5 "./file.png" --tab 8c08   # 上传本地文件
bb-browser frame "#iframe-id" --tab 8c08  # 切换到 iframe
bb-browser frame main --tab 8c08          # 返回主 frame
bb-browser dialog accept --tab 8c08       # 确认原生 alert/confirm
bb-browser dialog accept "text" --tab 8c08 # 确认 prompt 并输入文本
bb-browser press Enter --tab 8c08        # 发送按键
bb-browser press Control+a --wait-for "document.readyState==='complete'" --timeout 5000 --tab 8c08
bb-browser eval "document.title" --tab 8c08    # 执行 JS
bb-browser eval "fetch('/api/me').then(r=>r.json())" --tab 8c08  # 带登录态的请求
bb-browser network requests --with-body --json --tab 8c08        # 抓包
bb-browser trace start --tab 8c08        # 录制操作 + 网络时间线
bb-browser trace events --tab 8c08       # 查看时间线
bb-browser trace stop                    # 停止录制（数据保留）
bb-browser status                        # 受管浏览器 / daemon 状态
bb-browser screenshot page.png --tab 8c08      # 截图
bb-browser screenshot full.png --full --wait-for "document.querySelector('#app')" --wait-network-idle --timeout 10000 --tab 8c08  # 等待内容/网络就绪后整页截图
bb-browser download https://example.com/a.png ./a.png --tab 8c08  # 按 URL 下载图片
bb-browser download @3 ./hero.png --tab 8c08   # 按快照 ref 下载图片
```

`bb-browser <command> --help` 可只查看该命令的参数与选项。

### 命令面

| 分组 | 命令 |
|------|------|
| 导航 | `open <url> [--tab]`、`goto <url> --tab`、`back`、`forward`、`reload`、`close` |
| 观察 | `snap [-i] [-c] [-d <n>]`、`screenshot [path] [--full] [--wait-for <js>] [--wait-network-idle] [--timeout <ms>]`、`download <url\|ref> <path>`、`get text\|url\|title\|value\|html [ref]`、`eval "<js>"` |
| 交互 | `click`、`hover`、`fill`、`type`、`check`、`uncheck`、`select`、`upload`、`press`、`scroll` |
| Frame / 对话框 | `frame <selector>`、`frame main`、`dialog accept\|dismiss ["text"]` |
| Tab | `tab list`、`tab new [url]`、`tab select <ref>` |
| Site | `site list`、`site search <query>`、`site info <name>`、`site recommend`、`site update`、`site <name> [args]` |
| 调试 | `network`、`console`、`errors`、`trace start\|events\|body\|stop\|status`、`cookies`、`source grep` |
| 进程 | `daemon start\|status\|stop\|shutdown`、`daemon --foreground\|run [daemon opts]`、`status`、`guide`、`star` |

上述导航、观察、交互、Frame/对话框、调试命令需要带 `--tab <id>`（`open` 输出的
tabId），**`trace` 除外**（其 `--tab` 可选）。`open`、`tab`、`site` 组、`daemon`、
`guide`、`star`、`status` 不需要 `--tab`。`eval` 二选一：`--tab <id>` 或 `--domain <host>`。
所有命令支持 `--json` 输出和 `--jq <expr>` 内联过滤。

```bash
bb-browser site xueqiu/hot-stock 5 --jq '.items[] | {name, changePercent}'
# {"name":"云天化","changePercent":"2.08%"}
# {"name":"东芯股份","changePercent":"-7.60%"}

bb-browser site info xueqiu/stock   # 查看 adapter 参数、示例、域名
```

### `eval` 返回值

`eval` 返回 JSON 安全的数据：普通 JSON 值（字符串、数字、布尔、`null`、
普通对象/数组）原样返回；无法用 JSON 表示的值会被包成信封对象，而不是把
原始 CDP 描述对象直接打印给用户：

```json
{ "type": "undefined | nan | infinity | negative_infinity | negative_zero | bigint | function | symbol | date | regexp | map | set | reference", "description": "<可读描述>", "unserializableValue": "<原始值，如有>" }
```

| 表达式 | `result` |
|---|---|
| `undefined` | `{ "type": "undefined", "description": "undefined" }` |
| `NaN` | `{ "type": "nan", "description": "NaN", "unserializableValue": "NaN" }` |
| `Infinity` | `{ "type": "infinity", "description": "Infinity", "unserializableValue": "Infinity" }` |
| `-Infinity` | `{ "type": "negative_infinity", "description": "-Infinity", "unserializableValue": "-Infinity" }` |
| `-0` | `{ "type": "negative_zero", "description": "-0", "unserializableValue": "-0" }` |
| `10n`（bigint） | `{ "type": "bigint", "description": "10n", "unserializableValue": "10n" }` |
| `(function foo(){})` | `{ "type": "function", "description": "function foo() {}" }` |
| `Symbol('s')` | `{ "type": "symbol", "description": "Symbol(s)" }` |
| `new Date()`、`/re/`、`new Map()`、`new Set()` | `{ "type": "date" \| "regexp" \| "map" \| "set", "description": "<描述>" }` |

已知限制：嵌套的不可序列化值（例如 `{ a: 10n }`）仍会触发 Chrome 的
`Object couldn't be returned by value` 校验并以错误返回；此处不做第二轮求值。

## Daemon 配置

Daemon 默认绑定 `127.0.0.1:19824`，可通过 `--host` 自定义监听地址：

```bash
bb-browser daemon --host 127.0.0.1    # 仅 IPv4（解决 macOS IPv6 问题）
bb-browser daemon --host 0.0.0.0      # 监听所有网卡（用于 Tailscale / ZeroTier 跨机器访问）
```

如果 shell 或沙箱在命令退出时清理后台子进程（例如 Windows 带
`KILL_ON_JOB_CLOSE` 的 Job Object），请在长生命周期终端或进程管理器里前台运行
daemon：

```bash
bb-browser daemon --foreground --host 127.0.0.1   # 日志直接输出到当前终端
bb-browser daemon run --host 127.0.0.1            # 等价写法
```

### 连接另一台机器上的 Chrome（WSL2 / 容器 / 远程）

默认只找本机 `127.0.0.1` 上的 Chrome。要用别处的浏览器（典型场景：WSL2 里跑
bb-browser，想用 Windows 侧已登录的 Chrome），显式指定 CDP host：

```bash
bb-browser --cdp-host 172.20.144.1 --port 9222 open https://example.com
```

- 显式 `--cdp-host` 优先于 `BB_BROWSER_CDP_URL`。
- 指定了 `--cdp-host` 就连不上**硬失败**，不会退回本地浏览器 —— 否则会静默控制错的
  那个浏览器；只给 `--port` 时仍保持旧的「探不到就回退」行为。
- host 不是回环地址时会向 stderr 打一行警告：能访问那个 host 的一方都能控制这个浏览器。
- Windows 侧 Chrome 需要 `--remote-debugging-port=9222 --remote-debugging-address=0.0.0.0`，
  并在防火墙放行（WSL2 若不通，用 `netsh interface portproxy` 转发）。

### Chrome 从哪来

daemon 不用你手动起浏览器。顺序是：系统 Chrome / Edge / Brave → 之前下载过的
Chrome for Testing（`~/.bb-browser/browser/`）→ 自动下载一份 Chrome for Testing。

下载在 Windows / macOS / Linux 上都可用。解压在 Windows 上不依赖宿主 `unzip`
（进程内直接 inflate）；macOS / Linux 仍走系统 `unzip`，因为只有它会还原 bundle 里的
符号链接和可执行位。想完全关掉这套管理并自己起浏览器，用 `--no-chrome`（或
`BB_BROWSER_NO_CHROME=1`）配 `BB_BROWSER_CDP_URL` / `--cdp-host`。

### Hub 模式安全

daemon 以 `--hub` 启动时，任何能访问到 Hub 的调用者都可以调用 `browser` clip。
远程调用者只能使用一组 allowlist 命令（导航、观察、交互、tab、frame、对话框、
site adapter、stream）；`eval`、`cookies`、`source`、`network`、`trace`、
`console`、`errors`、`upload`、`download` 会被拒绝。三个环境变量可调整该策略（见
[SECURITY.md](SECURITY.md)）：

| 环境变量 | 默认 | 作用 |
|---|---|---|
| `BB_ALLOW_SENSITIVE_REMOTE` | 未设置（拒绝） | 置 `1` 后为远程调用者重新开放 `eval`、`cookies`、`source`、`network`、`trace`、`console`、`errors`、`upload`、`download`；本地 CLI 不受影响。 |
| `BB_ALLOW_PRIVATE_NETWORK_REMOTE` | 未设置（拒绝） | 置 `1` 后允许远程调用者导航到回环 / RFC1918 私网地址。 |
| `BB_CLIP_TOKEN`（或 `PINIX_CLIP_TOKEN`） | 未设置 | 设置后 clip 以 `tokenProtected` 注册，每次远程 invoke 都必须携带该 token；Hub 只转发，校验在 daemon 侧完成。clip **data** 通道不在此列：`pinix.v2.DataCommand` 没有 `clip_token` 字段，所以设了 token 后 data 命令会被直接拒绝，而不是无门禁放行；未设 token 时 data 通道无门禁。 |

远程调用者只能导航到 `http:`、`https:`、`about:blank` URL，且不能访问回环 /
私网；`file://` 仅本地 CLI 可用。

## 架构

```
AI Agent (Claude Code, Codex, Cursor 等)
       │ CLI（HTTP）
       ▼
bb-browser CLI ──HTTP──▶ Daemon ──controlConn CDP──▶ 你的真实浏览器
                           │
                    ┌──────┴──────┐
                    │ Per-tab     │
                    │ 事件缓存    │
                    │ (network,   │
                    │  console,   │
                    │  errors)    │
                    └─────────────┘
                           │ --hub 模式（可选）
                           ├──▶ Pinix Hub ──▶ Clip Web UI
                           └──▶ Streamer (bb-viewer) ──captureConn + inputConn CDP──▶ 浏览器
                                        └── WebRTC video + DataChannel ──▶ Clip Web UI
```

## 隐私与安全

- [PRIVACY.md](PRIVACY.md) — 哪些数据只在内存、哪些会落盘、什么永远不会离开本机。
- [SECURITY.md](SECURITY.md) — 威胁模型、Hub 命令 allowlist、运维加固清单。

## 许可证

[MIT](LICENSE)
