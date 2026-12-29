# bb-browser Agent 开发规范

## 维护仓库边界（强制）

- **只维护 fork `ID-VerNe/bb-browser`**；上游 `epiral/bb-browser` 已停更，不再接收任何提交、PR 或 issue。
- 所有 issue、分支、PR、评审、合并都在 fork 内完成：issue 开在 `ID-VerNe/bb-browser`，PR 的 base 是 `ID-VerNe/bb-browser:main`；**禁止**向 `epiral/bb-browser` 开 issue/PR 或 push。
- 社区 site adapter 库同样是 fork **`ID-VerNe/bb-sites`**（不是 `epiral/bb-sites`）：adapter 修复/新增一律在 `ID-VerNe/bb-sites` 开 PR 并合并。CLI 的 `site update` / 错误报告提示已指向该 fork（`COMMUNITY_REPO`），不要改回上游。
- `gh` 在 worktree 中可能默认解析到 upstream（例如评论落到 `epiral/...`）：每条 `gh` 命令都显式带 `--repo ID-VerNe/bb-browser` 或 `--repo ID-VerNe/bb-sites`。

## 架构

```
CLI ──HTTP──▶ Daemon ──controlConn CDP──▶ Chrome
                │
                │ --hub 模式 (可选)
                ├── Hub ProviderStream ──▶ Pinix Hub
                │
                │ Protocol 2
                └── Streamer (bb-viewer) ──captureConn + inputConn CDP──▶ Chrome
                         │
                         └── WebRTC video + DataChannel ──▶ Clip Web UI
```

**三根 CDP 连接到同一个 Chrome：**

| 连接 | Owner | 职责 |
|------|-------|------|
| controlConn | daemon | Agent 操作：tab/nav/site/DOM/click-by-ref |
| inputConn | streamer | Human 实时输入：鼠标/键盘/IME (DataChannel → CDP) |
| captureConn | streamer | 视频流：screencast → VP8 → WebRTC |

**组件：**

| 组件 | 位置 | 职责 |
|------|------|------|
| CLI | `packages/cli/` | 命令行入口，HTTP 调 daemon（含本地 site 目录加载与 OpenClaw 直连） |
| Daemon | `packages/daemon/` | 控制中心：CDP controlConn（含 OOPIF 子会话与隔离 BrowserContext）、HTTP API（`/command`、`/batch`、`/status`、`/shutdown`）、Hub 连接、site 执行、trace 导出、screencast 录屏、streamer 管理 |
| Shared | `packages/shared/` | 统一命令定义 (`commands.ts`)、协议类型 (`protocol.ts`)、AES-256-GCM 凭证库 (`auth-vault.ts`)、命名会话 (`session.ts`)、统一 CDP 发现 (`cdp-discovery.ts`)、本地 site 目录 (`site-catalog.ts`)、Pinix carrier 解包 (`pinix-carrier.ts`)、精简 DOM 快照脚本 (`buildDomTree.js`) |
| Streamer | `bb-viewer` repo | 纯视频 + 实时输入（Go binary，daemon 子进程） |

## Daemon 两种模式

```bash
# 本地模式：Agent 用 CLI 操作浏览器
bb-browser daemon start

# Hub 模式：前台运行 daemon 并注册到 Pinix Hub（`daemon start` 不会转发 --hub）
bb-browser daemon --hub https://hub.pinixai.com --hub-token xxx
# 或显式 run 子命令
bb-browser daemon run --hub https://hub.pinixai.com --hub-token xxx
```

`daemon start` 只调用 `ensureDaemon()`（`packages/cli/src/commands/daemon.ts`），额外参数不会转发给 daemon。需要后台 `daemon start` 连 Hub 时，可设置 `BB_BROWSER_HUB_URL`（或 `PINIX_HUB_URL`）与 `BB_BROWSER_HUB_TOKEN`（或 `PINIX_HUB_TOKEN` / `PINIX_TOKEN`）（`packages/cli/src/daemon-manager.ts`）。`daemon --foreground|run [daemon opts]` 会把 `--hub` / `--hub-token` 等选项原样转发给 daemon。

## 协议

### Protocol 1: CLI ↔ daemon (`POST /command` & `POST /batch`)

请求体是扁平的 `Request` 对象（没有 `params` 包装）：
`{"method": "snap", "tabId": "3ef9"}`
成功（HTTP 200）：`{"result": {"tab": "3ef9", "title": "Google", "url": "https://www.google.com/", "snapshotData": {"snapshot": "...", "refs": {}}}}`
失败（HTTP 200）：`{"error": {"message": "Unknown ref: 3. Run snapshot first."}}`

`POST /batch` 接受 `BatchRequest`（`{"commands": Request[], "continueOnError"?: boolean, "timeoutMs"?: number}`），在单次 HTTP 请求内顺序执行最多 100 步（`MAX_BATCH_STEPS = 100`），默认总预算上限 `DEFAULT_BATCH_MAX_TIMEOUT_MS = 300_000`，禁用 `batch`/`daemon`/`shutdown`（`DISALLOWED_BATCH_METHODS`），并自动把前序 `open` 步骤返回的 `tab` 传递给后续省略 `tabId` 的步骤（`open`/`tab_new`/`tab_list` 与 `eval --domain` 除外）。返回 `BatchResponse`（`ok`、`total`、`succeeded`、`failed`、`stoppedEarly`、`results`）。

HTTP 层状态码：非法 JSON / 非对象 / 非法 `timeoutMs` / 非法 batch 参数返回 400，`POST /command` 与 `POST /batch` 请求体超过 1 MiB（`MAX_COMMAND_BODY_BYTES`）返回 413，CDP 未连接返回 503，非回环 `Origin` 返回 403，Bearer 不匹配返回 401（`packages/daemon/src/http-server.ts`）。`GET /status` 还返回 `protocolVersion` 与 `version: BUILD_VERSION`（构建注入 `__BB_BROWSER_VERSION__`，未注入时回落 `0.0.0-dev`，见 `packages/shared/src/constants.ts`）。CLI 侧的 `--tab` 校验错误在发往 daemon 前直接输出 `{"error": {"message": "Missing --tab. Run 'bb-browser tab list' to see open tabs."}}`（`packages/cli/src/index.ts`）。

### Protocol 2: daemon ↔ streamer (`POST http://127.0.0.1:3334/command`)

| Method | Params | 说明 |
|--------|--------|------|
| connect | {cdpUrl} | 连接 CDP，创建 WebRTC peer |
| answer | {answer_sdp, candidates} | 完成 WebRTC 信令 |
| switch | {cdpUrl} | 切到新 tab（peer 不变） |
| stop | {} | 停止 |

## 统一命令定义

`packages/shared/src/commands.ts` 是所有命令的单一定义源。每个命令包含 `method`、`group`、`description`、`requiresTab`、可选的 `tabOperand`、`params`。`hub-bridge.ts` 注册 Hub clip、`commandToJsonSchema()` 生成 schema、`security.test.ts` 校验所有命令均已分类时都从这里读取。`requiresTab` 目前只是元数据（仅 `upload.test.ts` 断言），CLI 的 `--tab` 强制来自 `packages/cli/src/index.ts` 的 `TAB_REQUIRED_COMMANDS`（`tab_select` 的 tab 操作数由 `packages/cli/src/commands/tab.ts` 校验）。

添加新命令：
1. `commands.ts` — 添加 CommandDef（含 `requiresTab` / `params`）
2. `protocol.ts` — 添加 `ActionType`（及 `Request` / `ResponseData` 字段）
3. `command-dispatch.ts` — 添加处理分支；同时在 `security.ts` 中把新命令归入 `REMOTE_ALLOWED_COMMANDS` 或 `REMOTE_SENSITIVE_COMMANDS`（`security.test.ts` 会强制检查）
4. `packages/cli/src/commands/<name>.ts` + `packages/cli/src/index.ts` — CLI 命令（并同步补 `packages/cli/src/command-help.ts` 的 `COMMAND_HELP`）

## CLI 命令

命令面以 `packages/cli/src/index.ts` 的 dispatch 为准。`--tab` 规则与其中
`TAB_REQUIRED_COMMANDS`（`packages/cli/src/index.ts`）及 `eval` 分支一致：

- 免 `--tab`：`open`（可带 `--tab <id>` 复用已有 tab；省略 `--tab` 且省略 `url` 创建 `about:blank` 空白页）、`batch`（支持默认 `--tab` 并自动传播 `open` 返回的 `tab`）、`tab` 组、`session` 组、`auth save|list|delete`、`site` 组、`daemon`、`config`、`guide`、`star`、`status`、`trace`（`--tab` 可选）、`record`（`--tab` 可选）。
- `eval`：`--tab <id>` 与 `--domain <host>` 二选一，必填其一（`packages/cli/src/index.ts` 的 `case "eval"` 内联校验，没有独立的 `TAB_OR_DOMAIN_COMMANDS` 常量）。
- `auth login` 需 `--tab <id>`（在 `packages/cli/src/commands/auth.ts` 中校验）。
- 其余命令均需 `--tab <id>`（`open` 输出的短 ID），包括 `download` 与 `clipboard`。
- 全局 `--session <name>`（或 `BB_BROWSER_SESSION`，校验规则 `[a-zA-Z0-9_-]+`、最长 64 字符，`packages/shared/src/session.ts`）可在客户端侧绑定默认隔离会话。
- `config` 不需要 daemon（`packages/cli/src/index.ts` 的 `case "config"`）：`config [list]`、`config get|set|unset update-interval <duration>`、`config get|set|unset lang <en|zh-CN>`；interval 默认 6h，格式 `<正整数><m|h|d>`，范围 1m ~ 30d，存于 `~/.bb-browser/config.json` 的 `updateInterval`，`BB_BROWSER_UPDATE_INTERVAL` 优先（`packages/cli/src/settings.ts`）。`lang` 存为 `lang`，locale 解析优先级严格为 `BB_BROWSER_LANG` > config `lang` > `LC_ALL` > `LANG` > 默认 `zh-CN`（`packages/cli/src/i18n.ts`）；`en`/`en_US.UTF-8`/`zh-CN`/`zh_CN.UTF-8`/`zh-Hans` 等 POSIX/BCP-47 写法会归一化，`C`/`POSIX`/`C.UTF-8` 视为中性值继续回退，非法 env/config 不抛错而产生非致命 `warning`。文本 `config list` 输出 interval、lang 两行；`config list --json` **保持历史单个 interval 对象**（不新增 `lang` 键），仅把 lang 的 warning 合并进既有 `warning` 字段；`config get|set|unset lang --json` 输出 `{"key":"lang","value","source","default","configPath","warning?"}`（`source` 为 `env|config|lc_all|lang_env|default`）。非 config 命令在入口（`index.ts` main 早期）对非法 locale/config warning 打印一次到 stderr，`--json`/MCP 模式不写 stderr。CLI 单测通过 `packages/cli/src/__tests__/setup.ts`（经 `--import` 预加载）无条件钉住 `BB_BROWSER_LANG=zh-CN`，以兼容英文 shell 与历史中文断言；locale 专项测试均显式传 `env`/`configPath`/locale，不依赖进程环境。

| 组 | 命令 |
|----|------|
| 导航 | `open [url] [--tab <id>] [--wait-for <js>] [--wait-network-idle] [--timeout <ms>]`, `batch "<cmd1>" ... \| --stdin [--continue-on-error] [--timeout <ms>] [--tab <id>]`, `goto <url> --tab`, `back --tab`, `forward --tab`, `reload --tab`, `close --tab` |
| 观察 | `snap [-i] [-c] [-d <n>] [-s <sel>] [--wait-for <js>] [--wait-network-idle] [--timeout <ms>] --tab`（别名 `snapshot`）, `screenshot [path] [--full] [--annotate] [--wait-for <js>] [--wait-network-idle] [--timeout <ms>] --tab`, `download <url\|ref> <path> [--timeout <ms>] --tab`, `download wait <path> [--timeout <ms>] [--since <seq>] --tab`, `download list [--since <seq>] --tab`, `get text\|url\|title\|value\|html [ref] --tab`, `get attr <name> <ref> --tab`, `get count <selector> --tab`, `get box <ref\|selector> --tab`, `eval "<js>" [--tab <id> \| --domain <host>] [--args <json>] [--timeout <ms>] [--scoped]` |
| 交互 | `click/hover/fill/type/press/scroll/check/uncheck/select/upload/clipboard --tab`；`open/click/snap/screenshot` 支持 `--wait-for`/`--wait-network-idle`/`--timeout`，`press` 支持 `--wait-for`/`--timeout`；`upload <ref\|selector> <files...> [-s <selector>] [--nth <index>] --tab`；`clipboard read\|write [text] --tab`；`scroll <up\|down\|left\|right> [px] [--selector <sel>] --tab` / `scroll into-view <ref\|selector> --tab`；`check/uncheck` 会回读状态并在失败时报错（响应含 `checked`） |
| Frame / 对话框 | `frame list --tab`, `frame <target> --tab`（选择器/ref/name/URL，含跨域 OOPIF）, `frame main --tab`, `dialog accept\|dismiss ["text"] --tab`, `dialog status --tab`, `dialog disarm --tab` |
| Tab 与会话 | `tab [list]`, `tab new [url] [--isolated-context <name>]`, `tab select <ref>`（`close --tab <id>`）, `session [list]`, `session close <name>`, `session close-all`, `auth save\|login\|list\|delete`（全局 `--session <name>`） |
| Site | `site list`, `site search <query>`, `site info <name>`, `site recommend [--days <n>]`, `site update`, `site run <name> [args] [--raw-envelope]`, `site <name> [args] [--raw-envelope]` |
| 调试 | `network requests\|route\|routes\|unroute\|offline\|clear --tab`（`route` 支持 `--header`/`--resource-type`/`--status`/`--abort`/`--body`）, `console [--clear] [--since <seq>] --tab`, `errors [--clear] [--since <seq>] --tab`, `cookies [--filter <str>] --tab`, `source grep <pattern> --tab`；`trace start [--screenshots] [--snapshots] \| events \| body \| stop [path] \| export [path] \| status`（`--tab` 可选）；`record start [path] [--cursor] \| stop \| status`（`--tab` 可选） |
| 进程 / 杂项 | `daemon start\|status\|stop\|shutdown`, `daemon --foreground\|run [daemon opts]`（含 `--no-auto-dialog`、`--allowed-domains`、`--content-boundaries`）, `config [list]`, `config get\|set\|unset update-interval <duration>`, `config get\|set\|unset lang <en\|zh-CN>`, `status`, `guide`, `star` |

`open` / `goto` / `eval` / `snap` / `get` 在响应结果中可能附带 `result.warning`（`packages/daemon/src/command-dispatch.ts` 的 `withChallengeWarning`）：`packages/daemon/src/challenge-detection.ts` 的 `detectChallengeWarning` 只读检查页面（按 tab 导航缓存检测结果，限制 DOM 扫描范围，`BODY_TEXT_LIMIT = 4000`、`SHORT_CHALLENGE_TEXT_CHARS = 1200`）识别 Cloudflare/Turnstile 等机器人验证插屏，只检测不绕过、不新增网络请求。CLI 文本模式下 `packages/cli/src/result-warning.ts` 的 `printResultWarning` 把警告打印到 stderr（`提示：${warning}`），`--json` 下不写 stderr、保留 `result.warning`。

`--jq <expr>` 仅支持 `site` 命令（并隐含 `--json`；`packages/cli/src/cli-errors.ts` 的 `JQ_SUPPORTED_COMMANDS`），其它命令带 `--jq` 直接报错（`packages/cli/src/index.ts`）。在 `site` 组内通过 `emitSiteOutput()`（`packages/cli/src/commands/site.ts`）统一对所有 `site` 子命令生效（`site <adapter>`、`site run`（含 `--openclaw` 路径）、`site recommend`、`site list`、`site search`、`site info`、`site update`）。`site list`/`search`/`info` 直接读取本地 adapter 目录（`packages/shared/src/site-catalog.ts`），无需拉起 daemon；`site search` 把多个位置参数合并为一个查询，`matchSiteSearch()` 对空白分词做全部 token 的大小写不敏感 AND 匹配（忽略词序，覆盖 name/description/domain 与参数 key/description），daemon `site_search` 共用同一 matcher（空 query 全命中；CLI 交互层要求至少一个词，空白视为缺 query）。`site <name>` / `site run` 默认解包 `__pinix_site_result` carrier 信封（`--raw-envelope` 可保留原始元数据）。

快照与调试命令的实际行为：
- `snap` 的 ref 从 0 起始，输出形如 `button [ref=0]`（`packages/daemon/src/command-dispatch.ts:428-431` 的 `[ref=${refId}]`，`packages/shared/buildDomTree.js:8` 的 `startHighlightIndex: 0`）；CLI 的 ref 类命令接受 `@0` 或 `0`（如 `packages/cli/src/commands/click.ts:18-19`、`fill.ts:15-16`、`get.ts:23-24` 剥掉前导 `@`）。
- `snap -c/--compact`：`command-dispatch.ts:453,465-466` 实际省略 `<tag>` 后缀，并把文本截断长度从 120 缩短为 80、名称从 80 缩短为 50；**不**移除空结构节点。CLI `--help` 文案仍写「移除空结构节点」（`packages/cli/src/index.ts:163`、`command-help.ts:44`），以代码为准。
- `network requests` 同时支持位置参数过滤（`bb-browser network requests <filter> --tab <id>`）与 `--filter <str>`：二者同值放行、异值在 CLI 报 `Conflicting network filters` usage 错（`--filter ""` 显式空串等同不过滤，与位置空串一致）；`--limit <n>` 已从 `index.ts` 的 `case "network"` 经 `networkCommand`/`createParsedArgs` 透传到 `buildNetworkRequest`。network 的 `--limit` 按**原始 argv token 严格正整数**校验（`parseArgs` 把原始值留在 `ParsedArgs.rawValues.limit`，`parseNetworkLimit` 拒绝小数 `1.5`、指数 `1e3`、尾随字符 `5foo`、符号 `+2/-1`、前导零 `01` 与空串，错误回显原始输入），非法值在发请求前报 usage 错；全局 `--limit` 的 parser 仍是宽松 `parseInt`，`find` 等其他命令沿用，严格化只作用于 network。`console`/`errors` 的 help/registry 未声明且 CLI 仍未透传 `--filter`/`--limit`（daemon 的 console/errors 分支其实支持这两个字段）；`cookies` 读 `--filter`，`trace events` 读 `--filter`/`--limit`。
- 文本模式下 `network requests --with-body` 的请求体/响应体只预览 200 字符（`packages/cli/src/commands/network.ts:9-17` `BODY_PREVIEW_CHARS = 200` / `formatBodyPreview`），超长时输出 `…（已截断，共 N 字符，用 --json 查看完整内容）`；完整内容用 `--json`。
- `network` 清空用 `network clear` 子命令（`packages/cli/src/commands/network.ts:160-163`，`command-dispatch.ts:2718-2720`）；不存在 `network --clear`（`case "network"` 不读取 `parsed.flags.clear`，会被忽略并按 `network requests` 执行）。只有 `console` 与 `errors` 支持 `--clear`（`index.ts:633-642`）。
- `network` / `console` / `errors` 的 `--since` 支持数字 seq 或 `last_action`（`packages/daemon/src/tab-state.ts:279,331,360`）；`trace events --since` 只接受数字（`packages/cli/src/commands/trace.ts:31` 用 `Number(options.since)`，传 `last_action` 会变成 `NaN`、JSON 序列化为 `null`，daemon 在 `command-dispatch.ts:2846` 回退为 threshold 0，实测返回全部事件而非增量）。

`--json` 输出约定：多数 daemon-backed 返回 `{"result": {...}}` 或 `{"error": {"message": "..."}}`；例外为 `batch --json`（直接输出 `BatchResponse`：`{"ok", "total", "succeeded", "failed", "stoppedEarly", "results", "error"?}`）、`tab list --json`（`{"result": {"tabs": [...], "activeIndex": 0}}`）、`daemon status/start --json` 与 `status --json`（顶层状态对象，`/status` 含 `protocolVersion` 与 `version`）、`daemon stop --json`（`{"stopped": bool}`）、`config list --json`（历史单 interval 对象：`{"key":"update-interval","value","intervalMs","source","default","configPath","warning?"}`，不返回 lang，lang warning 合并进 `warning`）、`config get|set|unset update-interval --json`（同 interval 形状）、`config get|set|unset lang --json`（`{"key":"lang","value","source","default","configPath","warning?"}`，`packages/cli/src/commands/config.ts`）、`site list/search --json`（顶层数组）、`site info/recommend --json`（顶层对象）、`site update --json`（`{"success": true, ...}`）、`site <name>/site run --json`（`{"result": <adapter result>}`），以及忽略 `--json` 仍输出纯文本的 `guide` / `star`（`packages/cli/src/index.ts` 的 `guide`/`star` 分支未读取 `parsed.flags.json`）。

`trace stop` 只把 `traceSession.active` 置 `false` 并保留 `timeline` 供 `trace events` / `trace body` / `trace export` 查询（`packages/daemon/src/tab-state.ts` 的 `traceStop()`），直到下一次 `trace start` 覆盖或 daemon 退出；传入可选 `[path]` 时会同时导出 `.zip`（`fflate`）或 `.json` 包。`trace start --screenshots --snapshots` 会把每步截图与快照溢写到会话临时目录（单会话上限 100 MiB，`MAX_TRACE_SPILLED_BYTES`，`packages/daemon/src/trace-export.ts`）。`record` 通过 CDP `Page.startScreencast` 管道传给宿主机 `ffmpeg`（可选外部依赖，默认 1280×720 @ max 25 fps，支持 `.webm`/`.mp4`，`packages/daemon/src/screencast-recorder.ts`）。

版本与自动更新（`#194` / `#199`）：
- `/status` 返回 `version: BUILD_VERSION`（`packages/daemon/src/http-server.ts:388`，`packages/shared/src/constants.ts:14-15`，build 注入 `__BB_BROWSER_VERSION__`，未注入回落 `0.0.0-dev`）。CLI 的 `ensureDaemon()`（`packages/cli/src/daemon-manager.ts:188-221,285-432`）发现 daemon 未上报 `version` 或与 CLI 不一致时，输出一次 `bb-browser: daemon 版本不一致（daemon: ..., CLI: ...），正在重启 daemon 以加载当前版本代码。`（`--json` 下静默，`warnIfDaemonVersionMismatch`）并停止旧 daemon 重启；同版本内协议不匹配仍只提示。
- 自动更新成功后（`packages/cli/src/auto-update.ts:620-626` 的 `runAutoUpdateWorker`）会调用 `stopDaemon()` 停掉正在运行的 daemon，下一条命令启动新版本。
- `--no-auto-update`（或 `BB_BROWSER_NO_AUTO_UPDATE=1`）只禁用后台自动更新（`packages/cli/src/index.ts:250-261` 的 `autoUpdateAllowed` → `maybeAutoUpdate`）；`checkForUpdate()`（`packages/cli/src/update-check.ts`）仍会执行。更新检查间隔默认 6h（`packages/cli/src/settings.ts:20` `DEFAULT_UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000`），可由 `BB_BROWSER_UPDATE_INTERVAL` 或 `~/.bb-browser/config.json` 的 `updateInterval` 覆盖（范围 1m ~ 30d）；自动更新失败重试仍固定 24h（`packages/cli/src/auto-update.ts:41` `RETRY_MS`）。

`bb-browser <command> --help` 输出单命令帮助（`packages/cli/src/command-help.ts`），不再打印全局长帮助；新增命令时同步补 `COMMAND_HELP` 条目。

### Debug 命令参数约定

Debug 命令（`network`, `console`, `errors`, `trace`, `source`）有子命令的统一用 `--action` 参数（daemon 侧读取顺序见 `packages/daemon/src/command-dispatch.ts`）：

```bash
# CLI 用法（位置参数）
bb-browser source grep "api.example" --tab <id>
bb-browser trace start --tab <id>

# Hub invoke 用法（命名参数）
pinix invoke browser source --action grep --pattern "api.example" --tab <id>
pinix invoke browser trace --action start --tab <id>
pinix invoke browser network --action requests --excludeStatic true --tab <id>
```

旧参数名（`packages/shared/src/protocol.ts` 中标记 `@deprecated`）仍作为回退读取：`networkCommand`、`consoleCommand`、`errorsCommand`、`traceCommand`、`sourceCommand`，以及 `sourcePattern`（分别见 `command-dispatch.ts` 的 `network` / `console` / `errors` / `trace` / `source` 分支）。

## 设计不变量

1. **Daemon 是唯一操作 API**。CLI 和 Hub invoke 都通过 daemon。
2. **Streamer 不做业务逻辑**。不管 tab、不做导航。只做帧编码和输入转发。
3. **Tab ID 统一用 daemon 分配的短 ID**（如 `3ef9`）。Streamer 不知道 tab ID，只接收 CDP WebSocket URL。
4. **Site 执行在 daemon 内**。不 shell-out CLI。
5. **所有操作响应包含 `tab`**（短 ID）。分页/观测类响应包含 `cursor`（`network requests`、`console`、`errors`、`trace events`；`tab_list`、`site_list`、`site_info`、`site_search` 等非 tab 操作响应除外）。
6. **Per-tab 事件隔离**。tab 关闭时释放短 ID 和事件缓冲。
7. **`seq` 全局单调递增**，不可回退。
8. **Daemon 启动时清理旧进程**。`cleanupStaleDaemon()` 确保不残留。
9. **`network route` 走 Fetch domain，懒启用**。规则存在 `TabState.networkRoutes`，只有 `abort`/`fulfill` 规则会被映射成 `Fetch.enable` 的 pattern，最后一条移除时 `Fetch.disable`。禁止用 `patterns: ["*"]` 全量暂停再 continue —— 那会给每个请求加一次往返。新增拦截类型时改 `network-routes.ts`，不要散落在 dispatch 分支里。
10. **Hub invoke 视为不可信来源，并与统一安全边界协同**。`dispatchRequest(cdp, req, { source, allowedDomains, contentBoundaryNonce })` 的 `source` 区分 `cli`（本地，受信）与 `hub`（远程，不可信）。Hub 不校验调用者，所以敏感命令（`eval`/`cookies`/`source`/`network`/`trace`/`console`/`errors`/`upload`/`download`/`clipboard`/`auth`/`record`，见 `packages/daemon/src/security.ts` 的 `REMOTE_SENSITIVE_COMMANDS`）默认对远程关闭（`BB_ALLOW_SENSITIVE_REMOTE=1` 可放开），URL scheme 对远程只放行 http/https/about:blank（`file:` 仅本地 CLI 允许；远程 host 还会被限制在公网地址，`BB_ALLOW_PRIVATE_NETWORK_REMOTE=1` 可放开）。此外，`--allowed-domains` / `BB_ALLOWED_DOMAINS` 对 CLI 和 Hub 统一强制校验导航与子资源域名；`--content-boundaries` / `BB_CONTENT_BOUNDARIES=1` 为 `snap`/`get`/`eval` 输出包裹每进程 128-bit CSPRNG nonce 边界；`auth` 凭证库（`packages/shared/src/auth-vault.ts`）使用 AES-256-GCM + scrypt 加密落盘，强制 `0600` 权限且登录前校验页面 origin。新增命令时思考：远程调用这个命令会造成什么后果？把校验加在 `security.ts`，不要散落在 dispatch 分支里。URL 校验按 Chrome 的归一化语义做（先剥 TAB/LF/CR/NUL），且 `host:port` 只有在冒号前不是已知 scheme 时才当主机 —— 顺序反了 `javascript:0/x` 会被当成 host `javascript` 放行。
11. **自动化默认不抢前台**。受管 Chrome 默认打开可见窗口（设 `BB_CHROME_OFFSCREEN=1` 或 `BB_BROWSER_BACKGROUND=1` 时以 `--window-position=-3200,-3200` 藏在屏幕外），`Target.activateTarget` / `Page.bringToFront` 会抢焦点（`document.hasFocus()` 变 `true`），在部分条件下还会把窗口抬到可见区，所以默认路径一律不碰它们。输入路径统一走 `input-focus.ts`：`ensureSoftFocus` 只用 `Page.setWebLifecycleState("active")`，**不得**用它顺带打开 `Emulation.setFocusEmulationEnabled`（它会把后台 tab 的 `visibilityState` 翻成 `visible`，既让 rAF/timer 在后台跑起来，又让丢输入的判定失效）。`click` 派发后在 ref 所在文档窗口装探针确认落地，只有"探针明确未命中 **且** `visibilityState === "hidden"`"才允许硬激活。硬激活 = **一次** `Emulation.setFocusEmulationEnabled` 开关（`input-focus.ts` 的 `setFocusEmulation`）：探针读完才开，重放完在 `finally` 里关，开失败就跳过重放（`#17` 实测：离屏窗口下 `Target.activateTarget` **单独**从未恢复投递，且不移动窗口；「移窗 `+` activate」3 次成功 3 次失败、差异未定位，所以它不可靠；focus emulation 在每次运行里下一次读取即 `visible` 且点击落地——代价是开关期间 rAF 会恢复）。重放必须和它前面的探针、press 一起放在 `withTargetInputLock(targetId, …)` 的同一段里（页内探针只有一格，并发 click 会互相删除监听），并用第二个探针验证落地、把结论回报到 `click` 的 `replay` 字段。除这一处之外**禁止**打开 focus emulation，也不许把 `Target.activateTarget` 当"恢复投递"的手段。装探针前还要在元素自己的文档做 `document.elementFromPoint(x,y)` 命中测试（`getInteractablePoint` 的 `Runtime.callFunctionOn` 用元素所在 frame 的局部坐标，结果 `hitIsContent`）：命中 frame owner（IFRAME/FRAME/OBJECT/EMBED）时不装探针——ref 可能是 `<iframe>` 元素本身，点会被路由进子 frame。探针作用域按 ref 的 `rootChain`（或活动 OOPIF 会话）走到目标元素所在的文档窗口（顶层 = 顶层 `window`；同源 iframe/嵌套 iframe/影子内元素 = 对应 frame 的 `window`，`armInputProbe`/`readInputProbe`/`replayWithFocusEmulation` 都带 `scope`）：事件在 iframe 内派发不会冒泡到父 `window`，所以不能把探针装在顶层去观察子 frame。`scroll` 一律走 `scrollBy`/`scrollIntoView` 脚本，不派发 `mouseWheel`。
12. **OOPIF 与 Frame 作用域路由**（`packages/daemon/src/frame-routing.ts`）。`Target.setAutoAttach` 自动附加跨域 OOPIF 子 CDP 会话，与同源 frame 的 `Runtime.executionContextCreated` 统一管理。`frame <target>`（选择器 / ref / name / URL）切换后，`snap`、`eval`、`click`、`fill`、`get` 等命令路由到活动 frame（同源走 `contextId`，OOPIF 走子 `sessionId`）；主 frame 导航或活动 frame 销毁时自动重置，上下文不存在时明确报错提示重新 `frame` 或 `frame main`，禁止静默回落到主 frame。
13. **命名隔离会话与自动对话框守卫**。`--session <name>` / `tab new --isolated-context <name>` 通过 CDP `Target.createBrowserContext` 隔离 Cookie 与存储，`session close` / `session close-all` 释放对应上下文。未装配对话框处理器时，daemon 默认自动接受 `alert` / `beforeunload` 弹窗以防阻塞 CDP（可通过 `--no-auto-dialog` 或 `BB_BROWSER_NO_AUTO_DIALOG=1` 关闭）。
14. **事件循环与 CDP 性能约束**。daemon 热路径使用异步文件系统检查（`resolveWithinRootAsync` / `resolveWithExistingAncestorAsync`）、并行 tab attach 与 domain 启用、受控并发 `source grep`、按导航缓存 challenge 检测，以及 `buildDomTree.js` 字段白名单与延迟路径计算。

## Hub Clip 注册

Hub 模式下 daemon 只注册一个 `browser` clip（`packages/daemon/src/hub-bridge.ts` 的 `buildClipRegistrations()`）：

| Clip | 命令 |
|------|------|
| browser | `COMMANDS` 中所有非 `site` 组命令（`BROWSER_COMMANDS = COMMANDS.filter((c) => c.group !== "site")`，由 `commandToJsonSchema` 生成 schema）+ `stream.start/answer/close/switch` |

`site` 组的 `site_list` / `site_search` / `site_info` / `site_run` 不注册到 Hub clip（`hub-bridge.ts` 的 `BROWSER_COMMANDS` 过滤掉了 `group === "site"`；注释说明 site adapter 已迁移为 Hub 上的独立 Bun Clips，commit `8967a8c`）。`stream.*` 的 `inputSchema` 内置在 `STREAM_COMMANDS` 中，`tokenProtected` 为 `expectedClipToken() !== null`。

Clip Web UI 通过 Hub invoke 调用非 site 标准命令（tab_list、open、reload 等）和 stream 命令。

## Stream 生命周期 (view.html)

Clip Web UI (`web/view.html`) 通过心跳 + visibility 检测管理 stream 生命周期：

```
ACTIVE (visible) → Ping 每 5s via DataChannel (opcode 0x08)
IDLE   (hidden)  → Ping 每 10s, 30s 后自动 disconnect
CLOSED           → overlay 显示断开原因, 可点 Connect 重连
```

前端 30s idle disconnect（`web/view.html` 的 `IDLE_TIMEOUT_MS = 30000`）是第一道防线；daemon 侧 `HubBridge` 每 15s 向 Hub 发送一次 ping 心跳（`packages/daemon/src/hub-bridge.ts` 的 `HEARTBEAT_INTERVAL_MS = 15000`，并接收 `pong`）。当前仓库的 daemon 与 `web/view.html` 中没有独立的「后端 45s watchdog」实现。

`cleanup(reason)` / 状态机根据原因显示不同 overlay（`web/view.html` 的 `OVERLAY_MESSAGES`）：
- `user` → "Disconnected"
- `idle` → "Stream closed — tab was inactive"
- `cancelled` → "Connection cancelled"
- `network` → "Connection lost. Please try again."
- `timeout` → "Connection timed out. Please try again."
- `init` → "Click Connect to start"

关键实现约束（`web/view.html`）：
- 满足 WCAG 2.2 可访问性要求（ARIA 角色/live 区域、键盘焦点与快捷键捕获、对比度与标签页栏可访问性）
- ICE 断开使用 `ICE_DISCONNECT_GRACE_MS = 5000` 宽限期，避免短暂网络抖动误判掉线；对指针事件与调试日志渲染做节流
- 隐藏标签页的 30s 超时检测不用 `setTimeout`（hidden tab 被浏览器节流），而是用 `setInterval` + `hiddenSince` 时间戳；页面其它定时（如 tab 每 5s 轮询、ICE gathering 5s 超时）仍使用 `setTimeout`/`setInterval`
- `sendPing` 不用 `BigInt`（兼容性），用 `Math.floor(now / 0x100000000)` + `now >>> 0` 拆成两个 uint32
- `disconnect` 里 `invoke("stream.close")` 是 fire-and-forget，不 await

## Docker 运行模式

Docker 中 Chrome 必须以**有头模式**运行在 Xvfb 虚拟帧缓冲上。

```
Xvfb (:99) ← Chrome (headed, DISPLAY=:99) ← CDP screencast → bb-viewer → WebRTC
```

**为什么不能用 `--headless=new`：** Linux 上 `--headless=new` 跳过整个 X11/Ozone 显示层，导致 WebGL、`navigator.plugins`、屏幕信息等 API 返回异常值。Google 等反自动化系统检测这些底层渲染差异来识别 headless 浏览器。macOS 上 headless 没问题，因为 Chrome 仍链接完整的 Cocoa/CoreGraphics 框架，只是不显示窗口。

Chrome 始终以有头模式启动，不使用 `--headless=new`。macOS 上没有聚焦的用户 session 时 Chrome 自动离屏渲染（无可见窗口），效果等同 headless 但保留完整 GUI API。

**Docker 关键环境变量：**
- `DISPLAY=:99` — Xvfb 虚拟显示（Dockerfile 已设置）
- `XAUTHORITY=/home/node/.Xauthority` — `xauth` 认证文件（entrypoint 自动生成权限 `0600` 的 cookie，不再使用 `Xvfb -ac`）
- `BB_BROWSER_HOME=/data` — daemon/Chrome 数据目录（Dockerfile 已设置，对应 `-v bb-browser-data:/data`）
- `BB_CHROME_NO_SANDBOX=1` — 可选显式开关；Chrome 默认启用 OS 级沙箱（不再无条件传 `--no-sandbox`）。容器以非 root 用户 `node`（UID/GID 1000）运行；需要启用 Chromium user-namespace 沙箱的容器部署应配置兼容 Chrome 的 seccomp profile（如 `--security-opt seccomp=<chrome.json>`），仅在受限容器运行时无法启用 user-namespace 沙箱时显式设置 `BB_CHROME_NO_SANDBOX=1`（旧 root 容器挂载的 `/data` 卷升级后可能需要将属主调整为 `1000:1000`）

**Stealth 注入 = 有害：** Google 的反自动化不检测 CDP 本身，而是检测 `Emulation.setUserAgentOverride`、`Page.addScriptToEvaluateOnNewDocument` 等 CDP domain 调用。不注入任何 stealth，用裸 CDP 即可。

### Docker 构建

```bash
# 自包含多阶段构建（无需在宿主机预先执行 pnpm build，默认使用官方 Debian / npm 源，依赖由 pnpm-lock.yaml 锁定）
docker build --platform linux/amd64 -t bb-browser:amd64 .

# 可选：受限网络下通过 build-arg 覆盖 apt / npm 镜像源
docker build --platform linux/amd64 \
  --build-arg APT_MIRROR=mirrors.aliyun.com \
  --build-arg NPM_REGISTRY=https://registry.npmmirror.com \
  -t bb-browser:amd64 .

# 本地 Hadolint 检查与容器冒烟验证（与 .github/workflows/ci.yml 中的 docker job 一致）
docker run --rm -i hadolint/hadolint:v2.17.0-alpine < Dockerfile
docker run -d --name bb-smoke -p 127.0.0.1:19824:19824 bb-browser:amd64 \
  --host 0.0.0.0 --no-chrome --cdp-ws-url ws://127.0.0.1:9/devtools/browser/none --token smoke-token
curl -fsS -H "Authorization: Bearer smoke-token" http://127.0.0.1:19824/status
docker rm -f bb-smoke

# 运行（TURN 凭证自动从 Hub API 获取，不需要配置）
docker run -d --platform linux/amd64 --name bb-browser \
  -v bb-browser-data:/data -p 19825:19824 --shm-size=2g \
  -e CHROME_WINDOW_SIZE=1280,720 \
  bb-browser:amd64 --host 0.0.0.0 \
  --hub https://hub.pinixai.com --hub-token <token>
```

镜像内预装了 Chrome for Testing + bb-viewer（静态链接），运行时无需下载。
`--shm-size=2g` 防止 Chrome 因共享内存不足 crash。
TURN 环境变量（`TURN_URL`/`TURN_SECRET`）在 Hub API 不可用时作为回退（standalone 模式）。

**推荐：使用 Pinix 全家桶镜像 `lueco/pinix`，包含 pinixd + bb-browser + Chrome，一个 token 启动一切。**

### bb-viewer (streamer)

- 预编译 binary 在 COS 上，daemon 首次 stream 时自动下载到 `$BB_BROWSER_HOME/bin/bb-viewer`（默认 `~/.bb-browser/bin/bb-viewer`，见 `packages/daemon/src/hub-bridge.ts` 的 `ensureStreamerBinary`；内置支持 `darwin-arm64`、`darwin-x64`、`linux-amd64`）
- 静态链接 libvpx + libturbojpeg，不依赖用户系统库版本
- JPEG → I420 解码使用 `tjDecompress2` (RGB) 再手动转 I420，而非 `tjDecompressToYUVPlanes`（后者在 libturbojpeg 2.1.x 对奇数高度帧有 bug）
- Decoder 自动 round down 到偶数尺寸

### TURN relay

TURN 凭证优先通过 Hub API `GET /turn/credentials` 动态获取（24h TTL，`generateTurnCredentials` 默认 `ttlSeconds = 86400`），secret 只在服务端。
daemon 启动 streamer 时自动请求，不需要用户配置。
当 Hub API 未配置或请求失败时，回退到环境变量 `TURN_URL` / `TURN_SECRET`（standalone 模式，同样生成 24h TTL 凭证，见 `hub-bridge.ts` 的 `fetchTurnCredentials`）。

## 研发流程

仓库按以下管线走，新 agent 接手时照此执行：

1. **Issue**：工作项以 issue 为准（标题、证据、验收标准、范围外都写在 issue 里），不新建重复 issue。
2. **Worktree**：从 `origin/main` 开独立 worktree，分支名 `fix/<issue>-slug`（文档类用 `docs/<issue>-slug`）；主仓库工作区不动。
3. **Plan 评论**：先在 issue 下贴实施计划（逐条改法、取证命令、中英对照表、范围外、验收计划），再动手改代码。
4. **实现**：只改本分支；不改运行时行为、不新增依赖（除非 issue 明确要求）。
5. **PR**：push 到 fork 后 `gh pr create --repo ID-VerNe/bb-browser --base main`（base 必须是 fork，禁止对上游开 PR）；PR body 写清逐项处理表、实测证据（命令 + 输出摘要 + 测量日期）、未做项及原因；用 `Refs #<issue>`，合并时再关 issue。社区 adapter 改动则向 `ID-VerNe/bb-sites` 提 PR 并合并。
6. **独立评审**：PR 由其他 agent / 人独立评审，逐条核对验收标准。
7. **冲突检查**：合并前 rebase 解决与 fork `main` 的冲突，CI 绿。
8. **合并**：评审通过、冲突清零后在 fork 内合并（上游无合并权限，也不应向上游提交）。

## 代码规范

- Commit：`<type>(<scope>): <summary>`，英文；类型 `fix` / `feat` / `refactor` / `chore` / `docs` / `test` / `perf` / `ci`
- 本地测试入口（与 `.github/workflows/ci.yml` 一致）：

```bash
pnpm install --frozen-lockfile
pnpm build
bash scripts/smoke-packed-artifact.sh
pnpm typecheck
pnpm lint          # turbo run lint（含 packages/shared/buildDomTree.js）+ 根目录 tsup.config.ts / eslint.config.mjs
pnpm test          # 全量测试（所有包，含 *.browser.test.ts；packages/cli 自动发现 src 下 *.test.ts）
pnpm test:unit     # 仅单元测试（所有包，排除 *.browser.test.ts）
pnpm test:browser  # 仅真实浏览器测试（packages/daemon 中的 *.browser.test.ts）
```

- **CI / Publish 配置说明**：
  - `.github/workflows/ci.yml` 运行于 Node 22 + Node 24 Actions（`actions/checkout@v7`、`pnpm/action-setup@v6`、`actions/setup-node@v7`、`actions/cache@v6`），包含 5 个并行 job（`static`、`build-smoke`、`test-unit`、`test-browser`、`docker` 含 Hadolint + 多阶段构建 + `/status` 冒烟）以及汇总门禁 `check`；`turbo.json` 为各包测试声明了显式缓存输入（`Dockerfile`、`web/**`、`packages/daemon/src/**`、`.github/workflows/publish.yml`）。
  - `.github/workflows/publish.yml` 将 `workflow_run` 严格限定为本仓库 `main` 分支的 `push` CI 成功运行并做 `git merge-base --is-ancestor` 校验，且通过按阶段独立并发组将 `promote-latest` 轮询与核心发布路径解耦。

## 参考

- [bb-viewer issue #5](https://github.com/epiral/bb-viewer/issues/5) — Stream 生命周期设计
- [issue #224](https://github.com/ID-VerNe/bb-browser/issues/224) — daemon 生命周期（已修复）
