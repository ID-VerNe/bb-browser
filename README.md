<div align="center">

# bb-browser

### 坏孩子浏览器 BadBoy Browser

**你的浏览器就是 API。不需要密钥，不需要机器人，不需要爬虫。**

[![npm](https://img.shields.io/npm/v/@id-verne/bb-browser?color=CB3837&logo=npm)](https://www.npmjs.com/package/@id-verne/bb-browser)
[![release](https://img.shields.io/github/v/release/ID-VerNe/bb-browser?color=CB3837)](https://github.com/ID-VerNe/bb-browser/releases)
[![Node.js](https://img.shields.io/badge/Node.js-22.13+-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![License](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[English](README.en.md) · [中文](README.md)

</div>

---

> **这是 [epiral/bb-browser](https://github.com/epiral/bb-browser) 的维护分支。**
> 上游自 2026-05-29 起没有新的提交；本分支是其严格超集，并包含安全加固（见 [SECURITY.md](SECURITY.md)）。
> npm 上不带 scope 的 `bb-browser` 是无人维护的 0.14.2，**且受
> GHSA-mj8h-j29c-jjw9 影响 — 请不要使用。**

你已经登录了 Twitter、Reddit、YouTube、知乎、B站、LinkedIn、GitHub — 开启 Chrome 远程调试后 bb-browser 会自动附加到你的个人 Chrome **直接复用登录态**；未开启时则自动打开一个可见的持久化托管 Chrome 窗口（`~/.bb-browser/browser/user-data`），只需登录一次即可持久复用。

```bash
bb-browser site twitter/search "AI agent"       # 搜索推文
bb-browser site zhihu/hot                        # 知乎热榜
bb-browser site arxiv/search "transformer"       # 搜索论文
bb-browser site eastmoney/stock "茅台"            # 实时股票行情
bb-browser site boss/search "AI 工程师"            # 搜索职位
bb-browser site wikipedia/summary "Python"       # 维基百科摘要
bb-browser site youtube/transcript             # YouTube 字幕全文（在视频页运行，可选语言参数如 --lang en 或位置参数 en）
bb-browser site stackoverflow/search "async"     # 搜索 StackOverflow 问题
```

**50 个平台、约 150 条命令** — 具体列表与数量随 adapter 增减，以 `bb-browser site list`
当前输出为准（2026-12-23 执行 `bb-browser site list --json` 实测：50 个平台 / 146 条记录，
其中包含 2 个内部 helper 模块 `twitter/_helper`、`xueqiu/_helper`，即 144 条可运行命令）。
全部使用你真实浏览器的登录态。[社区 adapter →](https://github.com/ID-VerNe/bb-sites)

## 核心理念

互联网是为浏览器构建的。AI Agent 一直试图通过 API 访问它 — 但 99% 的网站不提供 API。

bb-browser 翻转了这个逻辑：**不是让网站适配机器，而是让机器使用人的界面。** adapter 在你的浏览器 tab 里跑 `eval`，用你的 Cookie 调 `fetch()`，或者直接调用页面的 webpack 模块。网站以为是你在操作。因为**就是你**。

| | Playwright / Selenium | 爬虫库 | bb-browser |
|---|---|---|---|
| 浏览器 | 无头、隔离环境 | 没有浏览器 | 你的个人 Chrome（开启远程调试时自动附加）或可见的持久化托管 Chrome |
| 登录态 | 没有，要重新登录 | 提取 Cookie | 直接复用个人 Chrome 登录态，或在 `~/.bb-browser/browser/user-data` 登录一次持久保存 |
| 反爬检测 | 容易被识别 | 猫鼠游戏 | 真实浏览器 — 无需 stealth 伪装 |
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
（读取 `dist-tags.latest`，按配置的间隔缓存于 `~/.bb-browser/update-check.json`；后台异步执行，
从不阻塞命令，`--json` / 非 TTY 场景也不会污染输出）。检查间隔优先级为环境变量
`BB_BROWSER_UPDATE_INTERVAL` > 配置文件 `~/.bb-browser/config.json`（键 `updateInterval`）>
默认 `6h`，格式 `<正整数><m|h|d>`，范围 1m–30d。可用
`bb-browser config set update-interval <duration>` 修改间隔（如 `30m`、`6h`、`1d`），
用 `bb-browser config unset update-interval` 恢复默认，或通过环境变量
`BB_BROWSER_UPDATE_INTERVAL` 临时覆盖；`bb-browser config` 查看当前生效值与来源
（`--json` 返回 `{key,value,intervalMs,source,default,configPath,warning?}`）；
非法或损坏的配置会被忽略并给出 warning，回落到默认值。检测到新版本后，
会在 detached 后台 worker 中执行
`npm install -g --prefix <当前全局前缀> @id-verne/bb-browser@<version>`，无需手动升级；
更新状态写入 `~/.bb-browser/auto-update.json`（锁文件 `~/.bb-browser/auto-update.lock`，
日志 `~/.bb-browser/auto-update.log`），失败后 24 小时内不再重试并回退手动升级提示（与检查间隔无关）。
源码构建、`npm link` 以及 pnpm 等非 npm 全局安装布局不会自动更新，仍会打印手动升级提示。
可用 `--no-auto-update` 或环境变量 `BB_BROWSER_NO_AUTO_UPDATE=1` 关闭自动更新
（CI 环境默认关闭，`CI=false` 可覆盖；该开关只关闭自动更新，不关闭版本检查）。
自动更新成功后会停止正在运行的 daemon，下一条命令会自动启动新版本。CLI 复用时若发现 daemon
未上报构建版本（`/status` 的 `version` 字段，开发环境未注入时为 `0.0.0-dev`）或构建版本与 CLI
不一致，也会自动停止并重启 daemon（stderr 提示一次，`--json` 下静默）；
同一构建内协议不匹配不强制重启，首次复用会提示 `bb-browser daemon stop`。

### 使用

```bash
bb-browser site update        # 拉取社区 adapter
bb-browser site recommend     # 看看哪些和你的浏览习惯匹配（默认最近 30 天，可用 --days <n>）
bb-browser site zhihu/hot     # 开搞
```

### OpenClaw

如果你使用 [OpenClaw](https://openclaw.ai)，目录查询（`site list`、`site search`、`site info`）会直接读取本地 adapter 文件，`--openclaw` 会直接通过 OpenClaw 内置浏览器运行 adapter JS — 无需本地 daemon 或额外浏览器配置。`--tab <id>` 可指定 OpenClaw 标签页，新打开的标签页会自动轮询等待页面就绪：

```bash
bb-browser site reddit/hot --openclaw
bb-browser site xueqiu/hot-stock 5 --openclaw --jq '.items[] | {name, changePercent}'
```

ClawHub Skill：[bb-browser-openclaw](https://clawhub.ai/yan5xu/bb-browser)

### Agent 接入（Claude Code / Cursor）

bb-browser 原生内置 stdio MCP server，同时支持 `bb-browser mcp` 与 `--mcp` 兼容参数，无需安装额外包，也继续支持直接调用 CLI：

**Claude Code**：

```bash
claude mcp add bb-browser -- npx -y @id-verne/bb-browser --mcp
```

或在 `.mcp.json` / Claude Code 配置中写入：

```json
{
  "mcpServers": {
    "bb-browser": {
      "command": "npx",
      "args": ["-y", "@id-verne/bb-browser", "--mcp"]
    }
  }
}
```

**Cursor**（`.cursor/mcp.json` 或 Settings → MCP）：

```json
{
  "mcpServers": {
    "bb-browser": {
      "command": "bb-browser",
      "args": ["mcp"]
    }
  }
}
```

可选启动参数：

- `--group <groups>`：按组裁剪暴露的工具集（例如 `--group navigate,observe,interact,site`），适配对工具数量有上限的客户端；可选组：`navigate`、`observe`、`interact`、`tab`、`frame`、`site`、`debug`
- `--session <name>`：为所有工具调用绑定默认隔离会话
- `--port <n>` / `--cdp-host <host>`：指定要连接的 Chrome CDP 端口或主机

有终端权限的 Agent 也可以直接调用 CLI：

```bash
bb-browser open https://example.com    # 输出 tabId，如 8c08
bb-browser snap -i --tab 8c08          # 拿到可交互元素的 ref
bb-browser click '@3' --tab 8c08       # 点击元素（PowerShell 下 @ref 需加单引号）
```

> **Windows PowerShell（`pwsh`）提示**：`@` 在 PowerShell 里是 splatting/数组语法，
> 带 `@` 的 ref 必须用单引号包裹，例如 `bb-browser click '@3' --tab 8c08`；
> 直接写 `@3` 会报「缺少 ref 参数」（bash/zsh/cmd 无需加引号）。

### 内置 Agent skills（离线）

npm 包随附 `skills/` 目录（`bb-browser` 与 `bb-browser-openclaw`），可离线查看或安装到各 Agent 的 skills 目录，**不需要启动 daemon 或 Chrome**：

```bash
bb-browser skills list                 # 列出内置 skill（名称、描述、参考文件数）
bb-browser skills get bb-browser       # 原样输出 SKILL.md
bb-browser skills get bb-browser --ref site-system.md   # 输出 references/ 下的参考文件
bb-browser skills install all          # 安装到当前项目 .agents/skills/<name>
bb-browser skills install bb-browser --target claude   # 安装到 .claude/skills/<name>
bb-browser skills install all --target all             # 同时安装 agents 与 claude 目录
bb-browser skills install bb-browser --global          # 安装到 ~/.agents/skills（或 ~/.claude/skills）
bb-browser skills install bb-browser --dir ./vendor/skills   # 自定义 skills 父目录
bb-browser skills install all --force  # 目标有本地修改时先覆盖（默认预检冲突并整体中止）
```

- 默认目标是项目级 `.agents/skills`；`--target claude` 写 `.claude/skills`，`all` 两者都写。
- 重复安装且内容一致时记为 `unchanged`（幂等）；目标已存在且内容不同、又未加 `--force` 时，会在写入前整体中止，避免半写或覆盖本地修改。
- 加 `--json` 可得到结构化输出（list/get/install 的字段见命令帮助 `bb-browser skills --help`）。
- `skill` 是 `skills` 的别名。

## 社区 site adapter

社区驱动，通过 [bb-sites](https://github.com/ID-VerNe/bb-sites) 维护。每个命令对应一个 JS
文件；请以 `bb-browser site list` 为当前权威列表。下表仅为示例分类，不是全量清单。
本地 `~/.bb-browser/sites/` 下的私有 adapter 优先级高于社区库（`~/.bb-browser/bb-sites/`），
社区库地址也可用环境变量 `BB_SITES_REPO` 覆盖。

| 类别 | 平台 | 命令 |
|------|------|------|
| **搜索引擎** | Google、百度、Bing、DuckDuckGo、搜狗微信 | search |
| **社交媒体** | Twitter/X、Reddit、微博、小红书、即刻、LinkedIn、虎扑 | search、feed、thread、user、notifications、hot |
| **新闻资讯** | BBC、Reuters、36氪、今日头条、东方财富 | news、search、newsflash、hot |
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

跟你的 AI Agent 说：*「帮我把 XX 网站 CLI 化」*。它会读 guide，用 `network --with-body` 抓包逆向，写 adapter，测试，然后向社区仓库提 PR。全程自动。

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
bb-browser open                        # 打开 about:blank 空白标签页（便于先挂路由再导航）
bb-browser batch "open" "network route *analytics* --abort" "goto https://example.com" "snap -i"  # 单次 POST /batch
bb-browser goto https://example.com/next --tab 8c08   # 在当前 tab 导航（保持上下文）
bb-browser snap -i --tab 8c08          # 可访问性树
bb-browser click '@3' --tab 8c08       # 点击元素（PowerShell 下 @ref 需加单引号）
bb-browser fill '@5' "hello" --tab 8c08  # 填写输入框
bb-browser check '@7' --tab 8c08       # 勾选复选框（回读校验状态）
bb-browser upload '@5' "./file.png" --tab 8c08   # 上传本地文件
bb-browser upload 'input[type=file]' "./a.pdf" --nth 1 --tab 8c08  # 按选择器上传第 2 个匹配
bb-browser frame list --tab 8c08          # 列出所有 frame（同源、跨域 OOPIF 与嵌套）
bb-browser frame "#iframe-id" --tab 8c08  # 按选择器、ref、name 或 URL 切换到 iframe
bb-browser frame main --tab 8c08          # 返回主 frame
bb-browser dialog accept --tab 8c08       # 先 arm 再触发；已有待处理对话框时立即接受它
bb-browser dialog accept "text" --tab 8c08 # arm 一个对 prompt 输入文本并接受的处理器
bb-browser dialog status --tab 8c08       # 查看待处理对话框、已装配处理器与自动接受状态
bb-browser dialog disarm --tab 8c08       # 解除已装配的对话框处理器
bb-browser clipboard read --tab 8c08      # 读取剪贴板文本（需要安全上下文）
bb-browser get box '@3' --tab 8c08        # 获取元素边界框（还支持 get attr、get count）
bb-browser scroll into-view '@3' --tab 8c08  # 滚动元素进入视口（或 scroll down 400 --selector ".list"）
bb-browser press Enter --tab 8c08        # 发送按键
bb-browser press Control+a --wait-for "document.readyState==='complete'" --timeout 5000 --tab 8c08
bb-browser press Ctrl+V --tab 8c08       # 组合键（Ctrl/Meta/Alt/Shift 别名均可）；不保证原生粘贴，见下方说明
bb-browser eval "document.title" --tab 8c08    # 执行 JS
bb-browser eval "fetch('/api/me').then(r=>r.json())" --tab 8c08  # 带登录态的请求
bb-browser eval "const t = document.title; t" --tab 8c08 --scoped   # 隔离作用域，可重复声明 const
bb-browser eval "(async()=>{await new Promise(r=>setTimeout(r,45000));return 'done'})()" --tab 8c08 --timeout 60000  # 单条 eval 60s
bb-browser network requests --with-body --json --tab 8c08        # 抓包
bb-browser network route "*/api/*" --body '{"ok":true}' --status 200 --header "X-Mock: 1" --resource-type Fetch --tab 8c08
bb-browser network offline on --tab 8c08  # 切换离线模式
bb-browser trace start --screenshots --snapshots --tab 8c08  # 录制操作 + 网络 + 控制台/错误时间线
bb-browser trace events --tab 8c08       # 查看时间线
bb-browser trace stop trace.zip          # 停止并导出便携 .zip/.json 包（内存数据保留）
bb-browser record start demo.webm --cursor --tab 8c08  # 通过 CDP screencast + ffmpeg 录制标签页视频
bb-browser record stop --tab 8c08        # 停止录制
bb-browser status                        # 受管浏览器 / daemon 状态
bb-browser screenshot page.png --annotate --tab 8c08  # 截图并叠加可交互元素编号与 ref 图例
bb-browser screenshot full.png --full --wait-for "document.querySelector('#app')" --wait-network-idle --timeout 10000 --tab 8c08  # 等待内容/网络就绪后整页截图
bb-browser click '@new-secret' --tab 8c08 --wait-for "document.querySelectorAll('input').length > 0" --wait-network-idle --timeout 10000
bb-browser snap -i --tab 8c08 --wait-for "document.querySelectorAll('input').length > 0" --wait-network-idle --timeout 10000  # 等 hydration 完成再快照
bb-browser download https://example.com/a.png ./a.png --tab 8c08  # 按 URL 下载图片
bb-browser download '@3' ./hero.png --tab 8c08   # 按快照 ref 下载图片或点击触发浏览器下载
bb-browser download wait ./report.pdf --timeout 30000 --tab 8c08  # 等待浏览器下载完成
bb-browser --session agent-a open https://example.com  # 在隔离的 CDP BrowserContext 会话中运行
bb-browser session list                  # 查看活动命名会话
bb-browser auth save work --url https://app.example.com/login --username alice  # 保存加密凭证配置
bb-browser auth login work --tab 8c08    # 从 AES-256-GCM 凭证库校验 origin 后填充登录表单
```

`bb-browser <command> --help` 可只查看该命令的参数与选项。

> **press 组合键与粘贴限制**：修饰键支持 `Control`/`Ctrl`、`Meta`/`Cmd`/`Command`、`Alt`/`Option`、`Shift`，大小写不敏感（如 `Control+a`、`Ctrl+V`、`Meta+V`、`Shift+Tab`）。CDP 合成按键不保证触发浏览器原生粘贴，`Ctrl/Cmd+V` 也不会再输入字面 `V`；响应可能带 `warning`。需要可靠写入文本时优先 `fill <ref> <text>`（`Input.insertText`），React 等受控组件可用原生 setter 赋值并派发 `input` 事件。敏感值跨 tab 传值（同源 `localStorage` 中转、用后即删、只回传长度）的完整示例见 `skills/bb-browser/SKILL.md`。

### 命令面

| 分组 | 命令 |
|------|------|
| 导航 | `open [url] [--tab <tabId>] [--wait-for <js>] [--wait-network-idle] [--timeout <ms>]`、`batch "<cmd1>" ... \| --stdin [--continue-on-error] [--timeout <ms>] [--tab <tabId>]`、`goto <url> --tab <tabId>`、`back`、`forward`、`reload`、`close` |
| 观察 | `snap [-i] [-c] [-d <n>] [-s <selector>] [--wait-for <js>] [--wait-network-idle] [--timeout <ms>]`（别名 `snapshot`）、`screenshot [path] [--full] [--annotate] [--wait-for <js>] [--wait-network-idle] [--timeout <ms>]`、`download <url\|ref> <path> [--timeout <ms>]`、`download wait <path> [--timeout <ms>] [--since <seq>]`、`download list [--since <seq>]`、`get text\|url\|title\|value\|html [ref]`、`get attr <name> <ref>`、`get count <selector>`、`get box <ref\|selector>`、`eval "<js>" [--tab <tabId> \| --domain <host>] [--args <json>] [--timeout <ms>] [--scoped]` |
| 交互 | `click <ref> [--wait-for <js>] [--wait-network-idle] [--timeout <ms>]`、`hover <ref>`、`fill <ref> <text>`、`type <ref> <text>`、`check <ref>`、`uncheck <ref>`、`select <ref> <value>`、`upload <ref\|selector> <files...> [-s <selector>] [--nth <index>]`、`press <key> [--wait-for <js>] [--timeout <ms>]`、`clipboard read\|write [text]`、`scroll <up\|down\|left\|right> [px] [--selector <sel>]`、`scroll into-view <ref\|selector>` |
| Frame / 对话框 | `frame list`、`frame <target>`、`frame main`、`dialog accept\|dismiss ["text"]`、`dialog status`、`dialog disarm` |
| Tab 与会话 | `tab [list]`、`tab new [url] [--isolated-context <name>]`、`tab select <ref>`、`session [list]`、`session close <name>`、`session close-all`、`auth save\|login\|list\|delete`（全局 `--session <name>` / `BB_BROWSER_SESSION`） |
| Site | `site list`、`site search <query>`、`site info <name>`、`site recommend [--days <n>]`、`site update`、`site run <name> [args...] [--raw-envelope]`、`site <name> [args...] [--raw-envelope]` |
| 调试 | `network requests\|route\|routes\|unroute\|offline\|clear`、`console [--clear] [--since <seq>]`、`errors [--clear] [--since <seq>]`、`trace start\|events\|body\|stop\|export\|status`、`record start\|stop\|status`、`cookies [--filter <str>]`、`source grep <pattern>` |
| 配置 | `config [list]`、`config get update-interval`、`config set update-interval <duration>`、`config unset update-interval` |
| 进程 / 杂项 | `daemon start\|status\|stop\|shutdown`、`daemon --foreground\|run [daemon opts]`、`status`、`guide`、`star` |

`--tab <id>`（`open` 输出的短 ID）对上述导航、观察、交互（含 `clipboard`）、Frame/对话框和调试命令都是必填的
——**`trace` 与 `record` 除外**，其 `--tab` 可选；`open` 的 `--tab` 也是可选的（省略时新建标签页，
同时省略 `url` 则创建 `about:blank` 空白页）；`batch` 支持可选的默认 `--tab`，并会自动将 `open`
步骤返回的 `tab` 传递给后续省略 `--tab` 的步骤；`eval` 在 `--tab <id>` 与 `--domain <host>` 中二选一；
`auth login` 需要 `--tab <id>`（`auth save`/`list`/`delete` 不需要）。
`tab` 组、`session` 组、`site` 组、`daemon`、`config`、`guide`、`star`、`status` 不需要 `--tab`。

除 `guide` 与 `star` 外（这两个命令只输出纯文本，忽略 `--json`），所有命令都支持 `--json` 输出；
`--jq <expr>` **仅支持 `site` 命令**（并隐含 `--json`）。在其它命令上使用 `--jq` 会直接报错
（`--jq 仅支持 site 命令（当前命令: ...）`）并以非零退出码结束。在 `site` 组内，`--jq`
对所有 `site` 子命令均生效（`site <name>`、`site run`、`site recommend`、`site list`、
`site search`、`site info`、`site update`）。默认情况下 `site <name>` / `site run`
会自动解包 `__pinix_site_result` carrier 信封并返回其中的 `data`；传入 `--raw-envelope` 可保留原始元数据。

`snap` 输出的 ref 从 0 起始（形如 `button [ref=0]`），命令行中用 `@0` 或 `0` 引用；
`snap -c/--compact` 会省略 `<tag>` 后缀，并把文本/名称的截断长度分别从 120/80 缩短到
80/50（不会移除空结构节点）。`network requests` 使用位置参数过滤（如
`bb-browser network requests "api" --tab 8c08`）；全局 `--filter` / `--limit` 在 CLI 侧仅由
`cookies` 与 `trace events` 读取（`network` / `console` / `errors` 的 daemon 侧虽支持
`filter`/`limit` 字段，CLI 目前未透传）。

`network requests --with-body` 在文本模式下仅预览请求体 / 响应体的前 200 字符；超过 200 字符时
输出 `…（已截断，共 N 字符，用 --json 查看完整内容）`。需要完整 body 时请加 `--json`。

```bash
bb-browser site xueqiu/hot-stock 5 --jq '.items[] | {name, changePercent}'
# {"name":"云天化","changePercent":"2.08%"}
# {"name":"东芯股份","changePercent":"-7.60%"}

bb-browser site info xueqiu/stock   # 查看 adapter 参数、示例、域名
```

`dialog` 采用 arm-first 语义：在触发对话框之前运行，armed 的处理器会响应下一次弹出的对话框；
如果运行命令时已有待处理对话框，则立即处理该对话框，而不是再等下一个。处理器触发后不会清空，
后续弹窗仍按该设置处理，直到被新的 `dialog` 命令覆盖或由 `dialog disarm` 解除。可用 `dialog status`
查看待处理对话框、已装配处理器与自动接受状态。默认情况下，未装配处理器时的 `alert` 和 `beforeunload`
弹窗会自动接受，以免阻塞 CDP 会话（可通过 daemon `--no-auto-dialog` 或 `BB_BROWSER_NO_AUTO_DIALOG=1`
关闭）。`accept [text]` 只对 prompt 对话框填入文本。

`check` / `uncheck` 会触发真实页面事件切换状态（原生 `input[type=checkbox|radio]` 与带
`aria-checked` 的 ARIA 控件走 `click()`；非 `input` 且暴露布尔 `.checked` 属性的自定义元素
回退为赋值并派发 `input`/`change`；取消勾选 radio 直接清空 `.checked`），随后回读
`checked` / `aria-checked`（最多等待约 800ms，每 50ms 轮询一次，以兼容 React 等异步更新）。
若元素不是可勾选控件（例如文本框、普通按钮），或状态在等待窗口内未变为目标值
（受控回弹、`disabled`、节点被重渲染替换），命令会报错并以非零退出码结束；
带 `--json` 时同样非零退出，不会静默报告成功。

`upload` 支持快照 ref、CSS 选择器或 `-s/--selector`。目标为 `<label>` 或包含
`input[type=file]` 的容器时，会自动解析到其中的文件输入框。CSS 选择器命中多个元素时，
**默认取第 0 个并在 stderr 输出警告**；用 `--nth <index>`（0 起始，默认 0）指定其它匹配，
索引越界会报错。`--nth` 只能与 CSS 选择器配合使用，不能用于快照 ref。

`eval` 额外支持：
- `--args <json>`：将 JSON 作为参数传入脚本（在包好的函数中作为第一个参数）。
- `--timeout <ms>`：单条 `eval` 的执行超时，默认 30000ms，可用环境变量 `BB_BROWSER_TIMEOUT`
  修改默认值；合法范围为 0–2147483647（32 位有符号整数上限）。超时错误会写明实际生效阈值、
  如何调大，并提醒脚本可能仍在页面运行且可能已产生副作用，重试前应先核查页面状态。
- `--scoped`：在独立函数作用域内执行，顶层 `const`/`let`/`class`/`var` 不会持久保留到页面，
  可重复声明同名变量（支持 `--args`、Promise 和表达式返回值）。默认情况下 `eval` 共享当前 tab
  的页面顶层作用域，顶层 `const`/`let`/`class` 声明会持久保留，重复声明同名标识符会报
  `SyntaxError`（错误输出附带提示）；也可以用 IIFE 包裹脚本。
- `frame <target>` 切换到 iframe（支持同源、跨域 OOPIF 与嵌套；可按 CSS 选择器、ref、frame name
  或 URL 匹配）后，后续 frame 作用域命令（`snap`、`eval`、`click`、`fill`、`get` 等）均路由到该
  iframe 的文档上下文中执行（`document` 指向 iframe 文档）；`frame list` 列出全部 frame，`frame main`
  切回主文档。主 frame 导航或目标 frame 销毁时会自动重置；若目标 iframe 已移除，会报错提示重新 `frame`
  或 `frame main`。
- `click` 的落点探针会安装在 ref 自身所在的文档窗口（通过 `rootChain` 或当前 OOPIF 会话），覆盖
  iframe 内的 ref。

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

### 人机验证 / 风控插屏提示

`open`、`goto`、`eval`（含 `--domain`）、`snap`、`get` 在检测到 Cloudflare / Turnstile 等
常见人机验证插屏时，会在响应的 `result.warning` 中附带警告，不改变命令成功/失败状态；
文本模式向 stderr 输出 `提示：...`，`--json` 模式下保留 `result.warning` 字段且不写 stderr。
该检测只读当前页面，不识别也不绕过验证码；`open` / `goto` 返回时页面可能尚未加载完成，
检测为 best-effort。看到该警告时，页面文本 / DOM 通常是验证页而不是目标内容，
请先核查页面标题与 URL，完成人工验证、降低请求频率或改用站点官方 API。

## Daemon 配置

Daemon 默认绑定 `127.0.0.1:19824`。可以通过 `--host` 自定义监听地址：

```bash
bb-browser daemon --host 127.0.0.1    # 仅 IPv4（解决 macOS IPv6 问题）
bb-browser daemon --host 0.0.0.0      # 监听所有网卡（用于 Tailscale / ZeroTier 跨机器访问）
```

如果 19824 端口已被占用且未显式传入 `--port`，daemon 会自动顺延尝试后续端口（最多 10 个，
仍不可用则由系统分配），并把实际地址写入 `~/.bb-browser/daemon.json`；显式指定 `--port`
时不会自动切换。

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

### 隔离会话与安全边界

- **命名隔离会话**：通过全局 `--session <name>`（或环境变量 `BB_BROWSER_SESSION`，匹配
  `[a-zA-Z0-9_-]+`，最长 64 字符）或 `tab new --isolated-context <name>`，在独立的 CDP
  `BrowserContext` 中隔离 Cookie、存储与标签页；用 `session list`、`session close <name>`、
  `session close-all` 管理会话。
- **加密凭证库**：`auth save <profile> --url <url> --username <user>` 使用 AES-256-GCM + scrypt
  将凭证加密存入 `$BB_BROWSER_HOME/vault.enc`（权限 `0600`；密码可通过 `--password`、`BB_AUTH_PASSWORD`
  或标准输入传入；主密钥优先级：`BB_AUTH_VAULT_KEY`/`BB_BROWSER_VAULT_KEY` > 系统钥匙串 > `0600`
  `.vault.key`）。`auth login <profile> --tab <id>` 会先校验当前页面 origin 与配置匹配再填充登录表单
  （加 `--no-submit` 可只填充不提交）。
- **域名白名单**：启动 daemon 时传入 `--allowed-domains "example.com,*.example.com"`（或设置
  `BB_ALLOWED_DOMAINS`），对 CLI 与 Hub 调用方的页面导航及子资源请求统一生效。
- **不可信内容边界**：启动 daemon 时传入 `--content-boundaries`（或设置 `BB_CONTENT_BOUNDARIES=1`），
  使用每进程 128-bit CSPRNG 随机 nonce 标记包裹 `snap` / `get` / `eval` 返回的页面内容，帮助下游 LLM
  区分页面数据与可信指令。

### Hub 模式安全

daemon 以 `--hub` 启动时，任何能访问到 Hub 的调用者都可以调用 `browser` clip。
远程调用者只能使用 `browser` clip 上注册的 allowlist 命令（导航、观察、交互、tab/会话、frame、对话框、
stream）；`eval`、`cookies`、`source`、`network`、`trace`、`console`、`errors`、`upload`、
`download`、`clipboard`、`auth`、`record` 会被拒绝。`site_*` 命令在 `security.ts` 中属于允许列表，
但 `hub-bridge.ts` 的 `BROWSER_COMMANDS` 过滤掉了 `site` 组（仅注册非 site 命令 + stream）。
三个环境变量可调整该策略（见 [SECURITY.md](SECURITY.md)）：

| 环境变量 | 默认 | 作用 |
|---|---|---|
| `BB_ALLOW_SENSITIVE_REMOTE` | 未设置（拒绝） | 置 `1` 后为远程调用者重新开放 `eval`、`cookies`、`source`、`network`、`trace`、`console`、`errors`、`upload`、`download`、`clipboard`、`auth`、`record`；本地 CLI 不受影响。 |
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
