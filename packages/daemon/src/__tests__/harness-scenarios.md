# bb-browser Harness Test Scenarios

这些场景用于验证 bb-browser 对 AI Agent 的可用性。每次大改后应该让 Agent 执行这些场景。

所有命令均以当前 CLI 为准（`node dist/cli.js <command> --help` / `packages/cli/src/command-help.ts`）：
统一使用 `--tab <id>` 指定标签页、位置参数传参。多数 daemon 命令在 `--json` 下输出 `{"result": {...}}` 或 `{"error": {"message": "..."}}`（没有旧版的 `success`/`data` 包装），但有若干例外：
- `batch --json` 直接输出 `BatchResponse`（`{"ok", "total", "succeeded", "failed", "stoppedEarly", "results", "error"?}`）；`tab list --json` 为 `{"result": {"tabs": [...], "activeIndex": 0}}`；`daemon status --json` / `status --json` 直接是顶层状态对象（如 `{"running": true, ...}`）；`daemon stop --json` 为 `{"stopped": bool}`。
- `site list --json` / `site search --json` 直接输出顶层数组；`site info --json` / `site recommend --json` 输出顶层对象；`site update --json` 输出 `{"success": true, "updateMode": ..., "communityRepo": ..., "communityDir": ..., "siteCount": ...}`；`site <name> --json` / `site run <name> --json` 输出 `{"result": <adapter 结果>}`（默认解包 `__pinix_site_result` carrier 信封，`--raw-envelope` 保留原始元数据；adapter 报错时为 `{"error": ..., "hint": ..., ...}`）。
- `guide --json` 与 `star --json` 忽略 `--json`，仍输出纯文本（`packages/cli/src/index.ts` 的 `guide`/`star` 分支未读取 `parsed.flags.json`）。
- `--jq <expr>` 仅 `site` 命令支持，对所有 `site` 子命令均生效（`list`/`search`/`info`/`recommend`/`update`/`<name>`/`run`），逐条按行打印匹配值（不包成 JSON 数组）。

> **Windows PowerShell（`pwsh`）注意**：`@` 是 splatting/数组语法，所有带 `@ref` 的参数必须用单引号包裹，如 `bb-browser fill '@3' "text" --tab <id>`；否则 CLI 收到空参数并报「缺少 ref 参数」。bash/zsh/cmd 可直接写 `@3`。

## 前提条件

- Chrome 已启动并开启 CDP（默认 9222；或由 daemon 自动托管启动）
- Daemon 已运行（首次运行 CLI 会自动启动）：
  - `bb-browser daemon start`（后台）
  - 或前台运行：`bb-browser daemon --foreground`（等价 `bb-browser daemon run`，日志直接输出，适合会清理后台子进程的沙箱 / Windows Job Object）
  - 或直接用 `node packages/daemon/dist/index.js --cdp-port 19222`（构建产物入口是 `packages/daemon/dist/index.js`；发布包内为 `dist/daemon.js`）
- 建议加 `--no-auto-update`（或设 `BB_BROWSER_NO_AUTO_UPDATE=1`）禁用后台自动更新（只关闭 `onNewer` / `maybeAutoUpdate`，`packages/cli/src/index.ts:250-261` 的 `autoUpdateAllowed`）；默认 6 小时（可配置）节流的 npm 版本检查 `checkForUpdate()` 仍会执行（写入 `~/.bb-browser/update-check.json`，见 `packages/cli/src/update-check.ts` 与 `packages/cli/src/settings.ts`）。更新检查间隔默认 6h，可用 `bb-browser config set update-interval <duration>`（写入 `~/.bb-browser/config.json`）或环境变量 `BB_BROWSER_UPDATE_INTERVAL` 调整（范围 1m~30d，优先级 env > config.json > 默认 6h）；非 TTY/`--json` 且启用自动更新时仅在有 `onNewer` 时才派生分离的刷新 worker
- 下文的 `bb-browser` 可替换为 `node dist/cli.js`（仓库根目录构建产物）

## 通用验证点（新行为）

- `bb-browser config [list]` / `config get|set|unset update-interval <duration>`：不需要 `--tab` 或 daemon，读写 `~/.bb-browser/config.json`（`packages/cli/src/commands/config.ts`、`packages/cli/src/settings.ts`）。
  - 实测：`node dist/cli.js config --json --no-auto-update` → `{"key":"update-interval","value":"6h","intervalMs":21600000,"source":"default","default":"6h","configPath":"..."}`。
- `daemon status --json` 与 `GET /status` 返回 `version: BUILD_VERSION`（`packages/shared/src/constants.ts` 的 `BUILD_VERSION`，`packages/daemon/src/http-server.ts:388`）；CLI 发现 daemon 未上报 `version` 或与 CLI 不一致时会输出一次「daemon 版本不一致…正在重启 daemon」警告并替换旧 daemon（`--json` 下静默，`packages/cli/src/daemon-manager.ts` 的 `isDaemonVersionMatch` / `warnIfDaemonVersionMismatch`）。
  - 实测（daemon 运行中）：`node dist/cli.js daemon status --json --no-auto-update` → `{"running": true, "protocolVersion": 1, "version": "2026.1202.102454", ...}`。
- 机器人验证插屏警告：`open`/`goto`/`eval`/`snap`/`get` 检测到 Cloudflare/Turnstile 等挑战页时，响应带 `result.warning`；文本模式在 stderr 打印 `提示：...`，`--json` 下保留 `result.warning` 且 stderr 干净（`packages/daemon/src/challenge-detection.ts`、`packages/cli/src/result-warning.ts`）。只检测提示，不绕过验证码。
- 文本模式下 `network requests --with-body` 只预览请求体/响应体前 200 字符，超出时输出 `…（已截断，共 N 字符，用 --json 查看完整内容）`（`packages/cli/src/commands/network.ts:9-17` 的 `BODY_PREVIEW_CHARS = 200` / `formatBodyPreview`）；完整内容用 `--json`。

## 场景 1: 搜索工作流

验证从打开网站到搜索结果的完整流程。

**步骤：**
1. `bb-browser open "https://www.bing.com"` 打开一个搜索引擎（或 DuckDuckGo）
2. `bb-browser get title --tab <id>` 确认页面加载成功
3. `bb-browser snap -i --tab <id>` 获取可交互元素列表
4. `bb-browser fill '@<搜索框ref>' "test query" --tab <id>` 填写搜索框
5. `bb-browser press Enter --wait-for "document.readyState === 'complete'" --timeout 5000 --tab <id>` 提交搜索（`press --wait-for` 先轮询布尔表达式为真再发按键）
6. `bb-browser screenshot result.png --wait-for "document.readyState === 'complete'" --wait-network-idle --timeout 10000 --tab <id>` 等待结果加载（替代已移除的 `wait --ms`）
7. `bb-browser snap --tab <id>` 查看搜索结果页
8. `bb-browser network requests --since last_action --json --tab <id>` 查看增量网络请求

**验证点：**
- `open` 返回 `result.tab`（短 tab ID，通常为 4 位小写十六进制字符串，冲突时会加长；见 `tab-state.ts` 的 `generateShortId`）
- `snap -i` 输出包含可操作的 `[ref=N]` 引用
- `fill <ref> "text"` + `press Enter` 组合可以完成搜索表单提交
- `network requests --since last_action` 返回 `result.networkRequests` 增量请求（只有搜索动作之后的请求）
- `result.cursor` 是 number 类型，可用于下次 `--since <cursor>` 增量查询

## 场景 2: 多 Tab 工作流

验证跨标签页操作的隔离性和切换。

**步骤：**
1. `bb-browser tab list --json` 获取当前标签页列表
2. `bb-browser open "https://example.com" --json` 打开第一个页面，记录 `result.tab` 为 `<tab1>`
3. `bb-browser open "https://httpbin.org/html" --json` 打开第二个页面（新 tab），记录 `result.tab` 为 `<tab2>`
4. `bb-browser tab list --json` 确认两个 tab 都存在
5. `bb-browser tab select <tab1>` 切换到第一个 tab
6. `bb-browser eval "document.title" --tab <tab1>` 验证是 example.com
7. `bb-browser tab select <tab2>` 切换到第二个 tab
8. `bb-browser eval "document.title" --tab <tab2>` 验证是 httpbin
9. `bb-browser network requests --json --tab <tab1>` 查看 tab1 的网络请求
10. `bb-browser network requests --json --tab <tab2>` 查看 tab2 的网络请求
11. `bb-browser close --tab <tab2>` 关闭第二个 tab
12. `bb-browser tab list --json` 确认只剩一个 tab

**验证点：**
- 每个 `open` 返回不同的短 tab ID（`result.tab` 为 string，且 `result.tabId` 为完整 targetId）
- `tab list --json` 中 `result.tabs[]` 每项有 `index`、`url`、`title`、`active` (boolean)、`tabId`、`tab`（短 ID string）；`result.activeIndex` 为当前活动索引
- `tab select <ref>` 返回 `result.activated: true`、`result.visibility`（`visible`/`hidden`/`prerender`/`unknown`）、`result.windowRestored`，离屏窗口仍为 `hidden` 时附带 `result.warning`；`<ref>` 可为短 ID、完整 targetId 或数字索引
- 网络请求按 tab 隔离（tab1 的请求不会出现在 tab2 中）
- `close --tab <tab2>` 后 `tab list` 正确更新

## 场景 3: 表单填写 + API 逆向

验证表单交互和网络请求捕获能力。

**步骤：**
1. `bb-browser open "https://httpbin.org/forms/post"` 打开表单页
2. `bb-browser snap -i --tab <id>` 获取表单元素
3. `bb-browser fill '@<姓名字段ref>' "Test User" --tab <id>` 填写姓名
4. `bb-browser fill '@<邮件字段ref>' "test@example.com" --tab <id>` 填写邮件
5. `bb-browser click '@<提交按钮ref>' --tab <id>` 提交表单
6. `bb-browser screenshot posted.png --wait-for "document.readyState === 'complete'" --wait-network-idle --timeout 10000 --tab <id>` 等待提交完成
7. `bb-browser network requests --since last_action --method POST --json --tab <id>` 查看 POST 请求
8. `bb-browser network requests --since last_action --method POST --with-body --json --tab <id>` 获取请求体与响应体
9. `bb-browser eval "document.body.innerText" --tab <id>` 查看响应页面内容

**验证点：**
- `fill` 返回 `result.value`（填入的文本）、`result.tab`、`result.seq`（不再有旧版 `success: true` / `data.seq` 包装）
- `click` 返回 `result.tab`、`result.seq`；后台标签页丢点击时会附带 `result.replay`（`delivered`/`unverified`/`dropped`/`unknown`/`skipped`）
- `network requests --method POST` 可以过滤出 POST 请求
- `--with-body` 附带请求头和响应体（`requestBody` / `responseBody`；请求体来自 `Network.requestWillBeSent` 的 `postData`，响应体通过 `Network.getResponseBody` 获取，见 `cdp-connection.ts` / `command-dispatch.ts`）
- `result.networkRequests` 中每个 `NetworkRequestInfo` 有 `requestId`、`url`、`method`、`type`、`timestamp`、`seq`
- `result.cursor`、`result.pendingRequests`、`result.tab` 均为预期类型

## 场景 4: Console/Error 监控

验证控制台和错误捕获的增量查询能力。

**步骤：**
1. `bb-browser open "about:blank"` 打开空白页
2. `bb-browser eval "console.log('hello'); console.warn('warning'); console.error('oops')" --tab <id>` 触发控制台输出
3. `bb-browser console --json --tab <id>` 获取所有控制台消息，记录 `result.cursor`
4. `bb-browser eval "setTimeout(() => { throw new Error('test error'); }, 0); 'scheduled'" --tab <id>` 触发未捕获 JS 错误（`Runtime.exceptionThrown`）
5. `bb-browser errors --json --tab <id>` 获取所有 JS 错误
6. 记录 `errors` 返回的 `result.cursor`
7. `bb-browser eval "console.log('new message')" --tab <id>` 再次触发输出
8. `bb-browser console --since <cursor> --json --tab <id>` 增量获取新消息
9. `bb-browser errors --since <cursor> --json --tab <id>` 增量获取新错误
10. `bb-browser console --clear --tab <id>` / `bb-browser errors --clear --tab <id>` 清空记录

**验证点：**
- `result.consoleMessages` 数组中每条消息有 `type`（`'log'|'info'|'warn'|'error'|'debug'`）、`text`、`timestamp`、`seq`（可选 `url`、`lineNumber`；CDP 的 `warning` 会归一化为 `warn`）
- `result.jsErrors` 数组中每条错误有 `message`、`timestamp`、`seq`（可选 `url`、`lineNumber`、`columnNumber`、`stackTrace`）
- `result.cursor` 是 number，可用于 `--since <cursor>` 增量查询
- `--since` 返回的结果不包含之前已查询过的消息
- `console` / `errors` 的 CLI 当前只转发 `--clear` 与 `--since`；daemon 协议本身支持 `filter` 与 `limit` 参数（见 `command-dispatch.ts`），如需文本过滤可对 `--json` 输出在本地筛选，或用 `trace events --filter` 过滤已录制的时间线

## 场景 5: 页面导航 + Snapshot 缓存失效

验证页面导航后 ref 缓存正确失效。

**步骤：**
1. `bb-browser open "https://example.com"` 打开页面，记录 `<id>`
2. `bb-browser snap -i --tab <id>` 获取元素引用
3. 记录某个 ref 编号（如 `@0`）
4. `bb-browser open "https://httpbin.org/html" --tab <id>` 在同一 tab 导航
5. 使用旧 ref 尝试 `bb-browser click '@<旧ref>' --tab <id>`，应该报错（`Unknown ref`）
6. `bb-browser snap -i --tab <id>` 重新获取新页面的引用
7. `bb-browser back --tab <id>` 后退
8. `bb-browser snap -i --tab <id>` 后退后重新获取

**验证点：**
- `open --tab <id>`（以及 `goto <url> --tab <id>`）会清空该 tab 的 ref 缓存（`command-dispatch.ts` 中 `tab.refs = {}`），旧 ref 返回错误 `"Unknown ref: N. Run snapshot first."`（或 `"Unknown ref: N. Run snapshot again."` 等带该前缀的错误）
- `open` / `goto` / `back` / `forward` / `reload` 返回 `result.tab` 和 `result.seq`（`goto` 还会返回 `result.url`）；注意 `back` / `forward` / `reload` 分支本身不清空 `tab.refs`，导航后应先重新执行 `snap -i`，不要复用旧 ref
- 每次 `snap` 返回的 `result.snapshotData.refs` 对应新页面内容，`result.tab` 为短 ID

## 场景 6: Trace 录制

验证操作录制功能。

**步骤：**
1. `bb-browser trace start --tab <id> --json` 开始录制（只录制指定 tab；省略 `--tab` 则录制所有当前及由被录制 tab 打开的新 tab）
2. 执行几个操作（`open`、`click`、`fill` 等）
3. `bb-browser trace status --json` 检查录制状态
4. `bb-browser trace events --tab <id> --json` 查看时间线（可加 `--type action|request|response|navigation`、`--filter <str>`、`--exclude-static`、`--since <seq>`、`--limit <n>`）
5. `bb-browser trace body <requestId> --json` 获取某个请求的请求体/响应体（如需要）
6. `bb-browser trace stop --json` 停止录制（数据保留，仍可用 `trace events` 查询）

**验证点：**
- `trace start` 返回 `result.traceStatus.recording: true`、`eventCount: 0`、`tracedTabs`（短 ID 数组）
- `trace status` 返回 `result.traceStatus.recording`（boolean）、`result.traceStatus.eventCount`（number）
- `trace events` 返回 `result.traceEvents`（数组）与 `result.cursor`；每条事件含 `seq`、`ts`、`tab`、`type`（`action`/`request`/`response`/`navigation`）
- `trace stop` 返回 `result.traceStatus.recording: false` 与 `eventCount`（注意：daemon 的 `stop` 分支只返回 `traceStatus`，不返回 `traceEvents`；历史事件请用 `trace events` 获取）
- 时间线有上限：最多保留最近 10,000 条事件（`MAX_TRACE_TIMELINE_ENTRIES`，见 `tab-state.ts`）

## 如何执行

用 AI Agent（Claude Code、Codex、Gemini CLI 等）执行以上场景，使用 `bb-browser` CLI（或 `node dist/cli.js`）。

```bash
# 启动 Chrome（如果没有运行；也可让 daemon 自动托管启动）
/Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome \
  --remote-debugging-port=19222 &
# Windows PowerShell 示例：
# & "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe" --remote-debugging-port=19222

# 启动 daemon（前台，便于观察日志）
cd /path/to/bb-browser
pnpm --filter @bb-browser/daemon build
node packages/daemon/dist/index.js --cdp-port 19222
# 或者用 CLI 管理后台 daemon：node dist/cli.js daemon start

# 让 Agent 通过 CLI 执行场景（也可直接调用 daemon HTTP API）
# POST http://127.0.0.1:19824/command   （Bearer token 在 $BB_BROWSER_HOME/daemon.json 中）
# GET  http://127.0.0.1:19824/status
```

Agent 的反馈即 harness 改进方向。常见改进信号：
- 某个步骤返回意外的响应格式 → 需要更新 protocol.ts 或 command-dispatch.ts
- 某个操作超时或失败 → 需要增加 `--wait-for` / `--wait-network-idle` 或改进 CDP 命令
- 增量查询返回错误的条目数 → 需要检查 seq/cursor 逻辑
- Agent 无法理解 snapshot 输出 → 需要优化快照树格式

## 场景 7: 冷启动 + PID 残留恢复

验证 daemon 被异常终止后 CLI 能自动恢复。

**步骤：**
1. 启动 daemon（如 `node dist/cli.js daemon start`），确认 `~/.bb-browser/daemon.json`（或 `$BB_BROWSER_HOME/daemon.json`）存在并记录 `pid`
2. 强制杀掉 daemon 进程：`kill -9 <daemon-pid>`（Windows PowerShell：`Stop-Process -Id <daemon-pid> -Force`）
3. 确认 `daemon.json` 残留（未被正常清理）
4. 运行 `bb-browser tab list`（任意不需要 `--tab` 的命令；注意 `eval` 缺 `--tab`/`--domain` 会在启动 daemon 前先报参数错误）— CLI 应检测到 PID 不存活，删除旧文件，并自动 spawn 新 daemon
5. 验证命令正常返回结果，`daemon.json` 被新 daemon 覆盖为新的 pid/host/port/token

**验证点：**
- `daemon.json` 包含 `pid`、`host`、`port`、`token`、`cdpHost`、`cdpPort`（可选 `cdpWsUrl`），文件权限 `0600`（`packages/daemon/src/index.ts` 的 `writeDaemonJson`）
- PID 不存活时自动清理并重启
- 新 daemon 写入新的 `daemon.json`
- 不依赖硬编码地址，使用 `daemon.json` 中的 host:port

## 场景 8: 批处理与空白页预置 (`POST /batch` + URL-less `open`)

验证在单次 CLI 调用与单次 `POST /batch` 请求中先建空白页、挂路由再导航并快照。

**步骤：**
1. `bb-browser batch "open" "network route *analytics* --abort" "goto https://example.com" "snap -i" --json`
2. 验证 `open` 省略 URL 与 `--tab` 时创建 `about:blank` 并把 `result.tab` 自动传递给后续步骤
3. 使用 `--stdin` 传入 JSONL 或逐行命令并测试 `--continue-on-error`

**验证点：**
- 响应为 `BatchResponse`（`ok`、`total`、`succeeded`、`failed`、`stoppedEarly`、`results`）
- 单次批处理上限为 `MAX_BATCH_STEPS = 100`，禁用 `batch`/`daemon`/`shutdown`

## 场景 9: 隔离会话、安全边界与加密凭证库

验证多 Agent 并行隔离与安全边界控制。

**步骤：**
1. `bb-browser --session agent-a open "https://example.com" --json` 与 `bb-browser --session agent-b open "https://example.com" --json`
2. `bb-browser session list --json` 确认两个独立命名会话存在
3. `bb-browser session close agent-a` 与 `bb-browser session close-all` 清理会话上下文
4. 以 `--allowed-domains "example.com,*.example.com" --content-boundaries` 启动 daemon，验证非白名单域名被拒绝，且 `snap` / `get` / `eval` 输出包含 `<<<BB_BROWSER_UNTRUSTED_CONTENT nonce="..." ...>>>` 边界标记
5. `bb-browser auth save demo --url "https://example.com/login" --username alice --password secret` → `bb-browser auth list`（确认不回显密码）→ `bb-browser auth delete demo`

**验证点：**
- 命名会话使用独立 CDP `BrowserContext`，Cookie/存储互不泄漏
- `--allowed-domains` 同时限制导航与子资源请求（`about:blank` 放行）
- `vault.enc` 权限为 `0600`（AES-256-GCM + scrypt），`auth login` 在填充前校验当前页面 origin

## 场景 10: OOPIF / Frame 路由、对话框守卫、查询与导出

验证跨域 iframe、自动对话框守卫、扩展观察/交互命令及 trace 导出 / 录屏。

**步骤：**
1. `bb-browser frame list --tab <id> --json` 列出同源与跨域 OOPIF frame；`bb-browser frame <target> --tab <id>` 切换并在 frame 内执行 `snap` / `eval` / `get box`；`bb-browser frame main --tab <id>` 切回主文档
2. `bb-browser dialog status --tab <id> --json` 查看自动接受状态与已装配处理器；`bb-browser dialog disarm --tab <id>` 解除处理器
3. `bb-browser screenshot annotated.png --annotate --tab <id>` 验证编号叠加与 ref 图例
4. `bb-browser get attr href '@0' --tab <id>`、`bb-browser get count "a" --tab <id>`、`bb-browser scroll into-view '@0' --tab <id>`、`bb-browser clipboard read --tab <id>`
5. `bb-browser network route "*/api/*" --body '{"ok":true}' --status 200 --header "X-Mock: 1" --resource-type Fetch --tab <id>`、`bb-browser network routes --tab <id>`、`bb-browser network offline on --tab <id>` / `off`
6. `bb-browser trace start --screenshots --snapshots --tab <id>` → 操作 → `bb-browser trace stop /tmp/trace.zip`（或 `trace export`）
7. 若宿主机安装了 `ffmpeg`：`bb-browser record start /tmp/demo.webm --cursor --tab <id>` → `bb-browser record status` → `bb-browser record stop --tab <id>`

**验证点：**
- OOPIF 子会话通过 `Target.setAutoAttach` 路由，主 frame 导航或子 frame 销毁时自动重置
- 未装配处理器时 `alert` / `beforeunload` 默认自动接受（`--no-auto-dialog` 可关闭）
- `trace export` 与 `record` 拒绝写入 `$BB_BROWSER_HOME` 内路径

## 自动化执行建议

可以用 `packages/daemon/src/__tests__/protocol-drift.test.ts` 作为基线，在 CI 中（有 Chrome 时）自动验证（`pnpm --filter @bb-browser/daemon test:drift`）。
对于需要真实网络的场景（搜索、httpbin），建议手动或在专用测试环境中执行。
