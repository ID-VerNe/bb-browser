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
| CLI | `packages/cli/` | 命令行入口，HTTP 调 daemon |
| Daemon | `packages/daemon/` | 控制中心：CDP controlConn、HTTP API、Hub 连接、site 执行、streamer 管理 |
| Shared | `packages/shared/` | 统一命令定义 (`commands.ts`)、协议类型 (`protocol.ts`) |
| Streamer | `bb-viewer` repo | 纯视频 + 实时输入（Go binary，daemon 子进程） |

## Daemon 两种模式

```bash
# 本地模式：Agent 用 CLI 操作浏览器
bb-browser daemon start

# Hub 模式：注册到 Pinix Hub，远程可用
bb-browser daemon start --hub https://hub.pinixai.com --hub-token xxx
```

## 协议

### Protocol 1: CLI ↔ daemon (`POST /command`)

请求：`{"method": "snap", "params": {"tab": "3ef9"}}`
成功：`{"result": {"tab": "3ef9", "title": "Google", "snapshot": "..."}}`
失败：`{"error": {"message": "Missing --tab", "hint": "Run 'bb-browser tab list'"}}`

### Protocol 2: daemon ↔ streamer (`POST /command`)

| Method | Params | 说明 |
|--------|--------|------|
| connect | {cdpUrl, ice?} | 连接 CDP，创建 WebRTC peer |
| answer | {answer_sdp, candidates} | 完成 WebRTC 信令 |
| switch | {cdpUrl} | 切到新 tab（peer 不变） |
| stop | {} | 停止 |

## 统一命令定义

`packages/shared/src/commands.ts` 是所有命令的单一定义源。每个命令包含 `method`、`group`、`description`、`requiresTab`、`params`。CLI 解析、daemon dispatch、Hub 注册都从这里读取。

添加新命令：
1. `commands.ts` — 添加 CommandDef
2. `protocol.ts` — 添加 ActionType
3. `command-dispatch.ts` — 添加处理分支
4. `packages/cli/src/commands/<name>.ts` + `index.ts` — CLI 命令

## CLI 命令

命令面以 `packages/cli/src/index.ts` 的 dispatch 为准。`--tab` 规则与其中
`TAB_REQUIRED_COMMANDS` / `TAB_OR_DOMAIN_COMMANDS` 一致：

- 免 `--tab`：`open`、`tab` 组、`site` 组、`daemon`、`guide`、`star`、`status`、`trace`（子命令，`--tab` 可选）。
- `eval`：`--tab <id>` 与 `--domain <host>` 二选一，必填其一。
- 其余命令均需 `--tab <id>`（`open` 输出的短 ID）。

| 组 | 命令 |
|----|------|
| 导航 | `open <url> [--tab]`, `goto <url> --tab`, `back --tab`, `forward --tab`, `reload --tab`, `close --tab` |
| 观察 | `snap [-i] [-c] [-d <n>] --tab`, `screenshot [path] [--full] [--wait-for <js>] [--wait-network-idle] [--timeout <ms>] --tab`, `download <url\|ref> <path> --tab`, `get text\|url\|title\|value\|html [ref] --tab`, `eval <js>` (`--tab` 或 `--domain`) |
| 交互 | `click/hover/fill/type/press/scroll/check/uncheck/select/upload --tab`；`press --wait-for <js> --timeout <ms>` / `screenshot --wait-for/--wait-network-idle` |
| Frame / 对话框 | `frame <selector> --tab`, `frame main --tab`, `dialog accept\|dismiss ["text"] --tab` |
| Tab | `tab list`, `tab new [url]`, `tab select <ref>` |
| Site | `site list`, `site search <query>`, `site info <name>`, `site recommend`, `site update`, `site run <name>`, `site <name> [args]` |
| 调试 | `network/console/errors/cookies/source --tab`；`trace start\|events\|body\|stop\|status`（`--tab` 可选） |
| 进程 / 杂项 | `daemon start\|status\|stop\|shutdown`, `daemon --foreground\|run [daemon opts]`, `status`, `guide`, `star` |

`bb-browser <command> --help` 输出单命令帮助（`packages/cli/src/command-help.ts`），不再打印全局长帮助；新增命令时同步补 `COMMAND_HELP` 条目。

### Debug 命令参数约定

Debug 命令（`network`, `console`, `errors`, `trace`, `source`）有子命令的统一用 `--action` 参数：

```bash
# CLI 用法（位置参数）
bb-browser source grep "api.example" --tab <id>
bb-browser trace start --tab <id>

# Hub invoke 用法（命名参数）
pinix invoke browser source --action grep --pattern "api.example" --tab <id>
pinix invoke browser trace --action start --tab <id>
pinix invoke browser network --action requests --excludeStatic true --tab <id>
```

旧参数名（`sourceCommand`、`traceCommand` 等）仍可用但已 deprecated。

## 设计不变量

1. **Daemon 是唯一操作 API**。CLI 和 Hub invoke 都通过 daemon。
2. **Streamer 不做业务逻辑**。不管 tab、不做导航。只做帧编码和输入转发。
3. **Tab ID 统一用 daemon 分配的短 ID**（如 `3ef9`）。Streamer 不知道 tab ID，只接收 CDP WebSocket URL。
4. **Site 执行在 daemon 内**。不 shell-out CLI。
5. **所有操作响应包含 `tab`**（短 ID）。观察类响应包含 `cursor`。
6. **Per-tab 事件隔离**。tab 关闭时释放短 ID 和事件缓冲。
7. **`seq` 全局单调递增**，不可回退。
8. **Daemon 启动时清理旧进程**。`cleanupStaleDaemon()` 确保不残留。
9. **`network route` 走 Fetch domain，懒启用**。规则存在 `TabState.networkRoutes`，只有 `abort`/`fulfill` 规则会被映射成 `Fetch.enable` 的 pattern，最后一条移除时 `Fetch.disable`。禁止用 `patterns: ["*"]` 全量暂停再 continue —— 那会给每个请求加一次往返。新增拦截类型时改 `network-routes.ts`，不要散落在 dispatch 分支里。
10. **Hub invoke 视为不可信来源**。`dispatchRequest(cdp, req, { source })` 的 `source` 区分 `cli`（本地，受信）与 `hub`（远程，不可信）。Hub 不校验调用者，所以敏感命令（`eval`/`cookies`/`source`/`network`/`trace`/`console`/`upload`/`download`）默认对远程关闭，URL scheme 也只放行 http/https/about:blank。新增命令时思考：远程调用这个命令会造成什么后果？把校验加在 `security.ts`，不要散落在 dispatch 分支里。URL 校验按 Chrome 的归一化语义做（先剥 TAB/LF/CR/NUL），且 `host:port` 只有在冒号前不是已知 scheme 时才当主机 —— 顺序反了 `javascript:0/x` 会被当成 host `javascript` 放行。
11. **自动化默认不抢前台**。Chrome 以 `--window-position=-3200,-3200` 藏在屏幕外，`Target.activateTarget` / `Page.bringToFront` 会抢焦点（`document.hasFocus()` 变 `true`），在部分条件下还会把窗口抬到可见区，所以默认路径一律不碰它们。输入路径统一走 `input-focus.ts`：`ensureSoftFocus` 只用 `Page.setWebLifecycleState("active")`，**不得**用它顺带打开 `Emulation.setFocusEmulationEnabled`（它会把后台 tab 的 `visibilityState` 翻成 `visible`，既让 rAF/timer 在后台跑起来，又让丢输入的判定失效）。`click` 派发后在 ref 所在文档窗口装探针确认落地，只有"探针明确未命中 **且** `visibilityState === "hidden"`"才允许硬激活。硬激活 = **一次** `Emulation.setFocusEmulationEnabled` 开关（`input-focus.ts` 的 `setFocusEmulation`）：探针读完才开，重放完在 `finally` 里关，开失败就跳过重放（`#17` 实测：离屏窗口下 `Target.activateTarget` **单独**从未恢复投递，且不移动窗口；「移窗 `+` activate」3 次成功 3 次失败、差异未定位，所以它不可靠；focus emulation 在每次运行里下一次读取即 `visible` 且点击落地——代价是开关期间 rAF 会恢复）。重放必须和它前面的探针、press 一起放在 `withTargetInputLock(targetId, …)` 的同一段里（页内探针只有一格，并发 click 会互相删除监听），并用第二个探针验证落地、把结论回报到 `click` 的 `replay` 字段。除这一处之外**禁止**打开 focus emulation，也不许把 `Target.activateTarget` 当"恢复投递"的手段。装探针前还要在元素自己的文档做 `document.elementFromPoint(x,y)` 命中测试（`getInteractablePoint` 的 `Runtime.callFunctionOn` 用元素所在 frame 的局部坐标，结果 `hitIsContent`）：命中 frame owner（IFRAME/FRAME/OBJECT/EMBED）时不装探针——ref 可能是 `<iframe>` 元素本身，点会被路由进子 frame。探针作用域按 ref 的 `rootChain` 走到目标元素所在的文档窗口（顶层 = 顶层 `window`；同源 iframe/嵌套 iframe/影子内元素 = 对应 frame 的 `window`，`armInputProbe`/`readInputProbe`/`replayWithFocusEmulation` 都带 `scope`）：事件在 iframe 内派发不会冒泡到父 `window`，所以不能把探针装在顶层去观察子 frame。`frame <selector>` 后 `eval` 用 `tab.activeFrameId` 对应的默认 execution context（`Runtime.executionContextCreated` 维护 `frameId → contextId`，`Runtime.evaluate` 传 `contextId`）；上下文不存在时报错提示重新 `frame` 或 `frame main`，禁止静默回落到主 frame。`scroll` 一律走 `scrollBy` 脚本，不派发 `mouseWheel`。

## Hub Clip 注册

Hub 模式下 daemon 注册：

| Clip | 命令 |
|------|------|
| browser | 所有标准命令 + `stream.start/answer/close/switch` |
| \<platform\> | 每个 site adapter 一个命令（如 `google/search`） |

Clip Web UI 通过 Hub invoke 调用标准命令（tab_list、open、reload 等）和 stream 命令。

## Stream 生命周期 (view.html)

Clip Web UI (`web/view.html`) 通过心跳 + visibility 检测管理 stream 生命周期：

```
ACTIVE (visible) → Ping 每 5s via DataChannel (opcode 0x08)
IDLE   (hidden)  → Ping 每 10s, 30s 后自动 disconnect
CLOSED           → overlay 显示断开原因, 可点 Connect 重连
```

**前端 30s idle disconnect 是第一道防线，后端 45s watchdog 是安全网。**

`cleanup(reason)` 根据原因显示不同 overlay：
- `user` → "Disconnected"
- `idle` → "Stream closed — tab was inactive"
- `network` → "Connection lost"

关键实现约束：
- 不用 `setTimeout`（hidden tab 被浏览器节流），用 `setInterval` + 时间戳
- 不用 `BigInt`（兼容性），用 `Math.floor` + `>>>`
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

**Stealth 注入 = 有害：** Google 的反自动化不检测 CDP 本身，而是检测 `Emulation.setUserAgentOverride`、`Page.addScriptToEvaluateOnNewDocument` 等 CDP domain 调用。不注入任何 stealth，用裸 CDP 即可。

### Docker 构建

```bash
# 构建（单阶段，下载预编译 bb-viewer + Chrome，阿里云 apt/npm 镜像）
docker build --platform linux/amd64 -t bb-browser:amd64 .

# 运行（TURN 凭证自动从 Hub API 获取，不需要配置）
docker run -d --platform linux/amd64 --name bb-browser \
  -v bb-browser-data:/data -p 19825:19824 --shm-size=2g \
  -e CHROME_WINDOW_SIZE=1280,720 \
  bb-browser:amd64 --host 0.0.0.0 \
  --hub https://hub.pinixai.com --hub-token <token>
```

镜像内预装了 Chrome for Testing + bb-viewer（静态链接），运行时无需下载。
`--shm-size=2g` 防止 Chrome 因共享内存不足 crash。
TURN 环境变量（`TURN_URL`/`TURN_SECRET`）仍可用于覆盖默认值。

**推荐：使用 Pinix 全家桶镜像 `lueco/pinix`，包含 pinixd + bb-browser + Chrome，一个 token 启动一切。**

### bb-viewer (streamer)

- 预编译 binary 在 COS 上，daemon 首次 stream 时自动下载（`~/.bb-browser/bin/bb-viewer`）
- 静态链接 libvpx + libturbojpeg，不依赖用户系统库版本
- JPEG → I420 解码使用 `tjDecompress2` (RGB) 再手动转 I420，而非 `tjDecompressToYUVPlanes`（后者在 libturbojpeg 2.1.x 对奇数高度帧有 bug）
- Decoder 自动 round down 到偶数尺寸

### TURN relay

TURN 凭证通过 Hub API `GET /turn/credentials` 动态获取（24h TTL），secret 只在服务端。
daemon 启动 streamer 时自动请求，不需要用户配置。
环境变量 `TURN_URL` / `TURN_SECRET` 可覆盖（standalone 模式）。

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
pnpm lint
pnpm test
```

## 参考

- [bb-viewer issue #5](https://github.com/epiral/bb-viewer/issues/5) — Stream 生命周期设计
- [issue #224](https://github.com/ID-VerNe/bb-browser/issues/224) — daemon 生命周期（已修复）
