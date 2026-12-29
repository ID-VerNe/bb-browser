# 带登录态请求与 Network 高级功能

## 带登录态的请求 — 用 eval + fetch

**CLI 当前没有 `fetch` 子命令**（`bb-browser fetch` 会报"未知命令"）。带 Cookie / 登录态的请求要在目标页面的上下文里用 `eval` 执行 `fetch()`。

### 基本用法

```bash
# GET，取状态码
bb-browser eval "fetch('/api/me.json').then(r=>r.status)" --tab 8c08

# GET，取 JSON
bb-browser eval "fetch('/api/me.json').then(r=>r.json())" --tab 8c08

# GET，取文本（截断，避免刷屏）
bb-browser eval "fetch('/api/list').then(r=>r.text()).then(t=>t.slice(0,2000))" --tab 8c08

# POST
bb-browser eval "fetch('/api/x',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({k:'v'})}).then(r=>r.json())" --tab 8c08

# 自定义请求头
bb-browser eval "fetch('/api/x',{headers:{'Authorization':'Bearer token'}}).then(r=>r.status)" --tab 8c08

# 自定义执行超时 / 隔离作用域（可选）
bb-browser eval "(async()=>{await new Promise(r=>setTimeout(r,45000));return 'done'})()" --tab 8c08 --timeout 60000
bb-browser eval "(() => { const c = document.querySelector('#box'); return c.textContent; })()" --tab 8c08 --scoped
```

### 关键约束

| 约束 | 说明 |
|------|------|
| `--tab` 或 `--domain` 必填 | 用 `--tab <tabId>` 或 `--domain <host>` 定位执行上下文（二选一） |
| 不支持顶层 `await` | 内部是 `awaitPromise: true`，写成 `.then(...)` 链即可等待结果（或包在异步 IIFE 里） |
| 相对路径基于 tab 的 origin | `/api/me.json` 就是当前页面域下的路径 |
| 受页面 CORS 约束 | 跨域请求需目标站点允许，浏览器内不发同源外的裸请求 |
| 返回值大小 | 长文本先 `slice()`，再用 `--json` 输出便于解析 |
| 默认超时 30s | 可用 `--timeout <ms>` 覆盖单条预算（上限 2147483647），或 `BB_BROWSER_TIMEOUT` 改默认值；超时不中断页面脚本，重试前先核查页面状态 |
| 顶层声明共享作用域 | 默认在当前 tab 的页面顶层作用域执行，重复 `const`/`let`/`class` 会报 `SyntaxError`；用 IIFE 或 `--scoped` 隔离 |

### 保存到文件

`eval` 没有 `--output`，长结果用 shell 重定向：

```bash
bb-browser eval "fetch('/api/export').then(r=>r.text())" --tab 8c08 > data.json
```

### 典型场景

```bash
# 检查登录状态
bb-browser eval "fetch('/api/me.json').then(r=>r.status)" --tab 8c08

# 调用内部 API 并取 JSON
bb-browser eval "fetch('https://internal.company.com/api/dashboard').then(r=>r.json())" --tab 8c08

# 提交表单数据
bb-browser eval "fetch('/api/submit',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'test',value:123})}).then(r=>r.json())" --tab 8c08
```

---

## network 命令 — 网络监控与拦截

### 子命令一览

所有 network 子命令都必须带 `--tab <tabId>`。

```bash
# 查看网络请求
bb-browser network requests --tab 8c08
bb-browser network requests --with-body --json --tab 8c08

# 拦截请求（阻止）
bb-browser network route "*analytics*" --abort --tab 8c08

# 拦截请求（mock 响应，支持状态码、可重复 --header、--resource-type）
bb-browser network route "*/api/user" --body '{"mock":"data"}' --status 200 \
  --header "Content-Type: application/json" --header "X-Mock: 1" \
  --resource-type Fetch --tab 8c08

# 查看当前活跃拦截规则
bb-browser network routes --tab 8c08

# 移除指定拦截规则（可配合 --resource-type）
bb-browser network unroute "*analytics*" --tab 8c08

# 移除所有拦截规则
bb-browser network unroute --tab 8c08

# 切换离线模式仿真
bb-browser network offline on --tab 8c08
bb-browser network offline off --tab 8c08

# 清空请求记录
bb-browser network clear --tab 8c08
```

### network requests 详解

```bash
# 查看所有请求（省略子命令时 `network` 也默认等价于 requests）
bb-browser network requests --tab 8c08
bb-browser network --tab 8c08

# 按关键词过滤（位置参数，匹配 URL 子串，区分大小写）
bb-browser network requests "api" --tab 8c08

# 包含请求/响应体（文本模式仅预览前 200 字符；完整内容加 --json）
# 响应体在查询时实时获取，reload/导航后可能只剩 bodyError，需在导航前查询
bb-browser network requests --with-body --tab 8c08

# 排除静态资源 + 增量
bb-browser network requests --exclude-static --since <seq> --tab 8c08

# 按 HTTP 方法 / 状态码过滤
bb-browser network requests --method GET --status 4xx --tab 8c08

# 组合使用
bb-browser network requests "api" --with-body --json --tab 8c08
```

可用查询选项（`node dist/cli.js network --help`）：位置参数 `filter`、`--filter <str>`、`--limit <n>`、`--with-body`、`--exclude-static`（跳过 `/_next/static/` 及 js/css/图片/字体/map 等静态扩展名）、`--method <method>`、`--status <code|4xx|5xx>`、`--since <seq|last_action>`。`--json` 返回 `{ result: { networkRequests, pendingRequests, tab, cursor } }`。

> 注：位置参数过滤与 `--filter <str>` 等价（`bb-browser network requests "api" --tab 8c08` 或 `bb-browser network requests --filter api --tab 8c08`）；二者同时给出且值不一致时 CLI 直接报 usage 错误（`Conflicting network filters`），值相同则放行；显式空串 `--filter ""` 等同不过滤（与位置参数空串一致）。`--limit <n>` 限制返回条数，只接受 `1` 起的纯数字正整数：`0`、负数、小数（如 `1.5`）、指数（`1e3`）、尾随字符（`5foo`）、前导零（`01`）和非数字都会在发送前报 usage 错误并回显原始输入；daemon 还会按环形缓冲容量截断。

输出格式（文本模式，`packages/cli/src/commands/network.ts`）：
```
网络请求 (1 条):

GET https://api.example.com/data
  类型: Fetch, 状态: 200 OK
  请求头: 5, 响应头: 8        # --with-body 时显示
  请求体: {"query":"test"}    # --with-body 时显示（无请求体则省略）
  响应体: {"result":[...]}    # --with-body 时显示（无响应体则省略）

cursor: 42
```
HTTP/2 响应若没有 reason phrase，`statusText` 为空，同理实际只显示 `200 `（代码为 `${req.status} ${req.statusText || ''}`）。
`--with-body` 文本模式下，请求体/响应体超过 200 字符会被截断并标注 `…（已截断，共 N 字符，用 --json 查看完整内容）`（`BODY_PREVIEW_CHARS = 200` / `formatBodyPreview`，见 `packages/cli/src/commands/network.ts`）。

当某条请求取响应体失败（`bodyError` 非空）时，文本模式不再只打印一行 `Body错误: ...`，而是输出多行醒目警告：保留原始 CDP 错误，并针对「reload/导航后资源被回收」（`No resource with given identifier found`）给出原因和「导航前立即查询/先保存」的建议；英文环境输出对应英文。`--json` 不受影响，仍返回原始 `bodyError` 字符串。

说明：
- 状态值为 `pending`（未完成）、`FAILED (<reason>)`（失败）或 `<status> <statusText>`。
- 无记录时输出 `没有网络请求记录` 并提示使用 `network requests` 会自动开始监控。

#### 响应体丢失（bodyError）与导航时序

`--with-body` 不是在请求完成时缓存响应体，而是在**查询时**才调用 CDP `Network.getResponseBody`。响应资源只在 CDP 仍持有该请求时可取；如果请求完成后发生过 `reload`、页面跳转或新的导航，浏览器可能已经回收旧请求的响应资源，此时状态码、URL 等元数据仍在，但 `responseBody` 缺失，只返回：

```json
{
  "url": "https://example.com/submit",
  "method": "POST",
  "status": 200,
  "bodyError": "Network.getResponseBody: No resource with given identifier found"
}
```

文本模式会把它显示为醒目的多行警告（含可能原因与建议）；`--json` 仍原样保留 `bodyError` 字段，不会因为取 body 失败而让整条请求报错或改变字段。

应对：

- **在请求完成后、reload/导航前立即查询**：提交表单、点击触发 POST 后，先执行 `bb-browser network requests "<filter>" --with-body --json --tab <id>`，再做刷新或跳转。
- **必然跳转时先落盘**：如果提交后页面一定会导航，在跳转前把响应体重定向保存（`... --json > submit.json`），或在跳转前用 `eval` 读取/转发需要的数据。
- **导航后才发现没存**：旧响应体通常无法通过 `network requests --with-body` 或 `trace body` 补取（二者底层都是查询时的 `getResponseBody`）；可尝试用 `eval`/`fetch` 重新请求，或从服务端日志/业务页面找回。
- 若错误不是 `No resource with given identifier found`（例如响应体过大、请求尚未完成），文本警告会给出通用原因；可先确认请求已完成（状态非 `pending`）并缩小过滤范围后重试。

> 注意：`network clear` 只清空 daemon 的请求记录，**不会**释放或缓存响应体；`reload` 后新页面的请求是独立记录，旧的提交 POST 仍可能在列表里但 body 已不可取。

### network route 详解

拦截匹配 URL 的请求（CDP Fetch domain，懒启用：没有规则时零开销；最后一条规则移除时自动 `Fetch.disable`）：

```bash
# 阻止广告/追踪请求
bb-browser network route "*analytics*" --abort --tab 8c08

# Mock API 响应（默认 200，可用 --status、可重复 --header、--resource-type 精细控制）
bb-browser network route "*/api/user" --body '{"name":"test","role":"admin"}' \
  --header "Content-Type: application/json" --header "X-Env: mock" \
  --resource-type Fetch --tab 8c08
bb-browser network route "*/api/error" --body '{"error":"boom"}' --status 500 --tab 8c08

# 查看当前活跃规则
bb-browser network routes --tab 8c08

# 仅按资源类型阻断图片
bb-browser network route "*" --abort --resource-type Image --tab 8c08
```

- `--header "Name: Value"` 可重复传入多条，冒号前不能为空且不能包含换行符。
- `--resource-type <type>` 按 CDP 资源类型过滤（如 `Fetch`、`XHR`、`Script`、`Image`、`Document`、`Stylesheet` 等），`unroute` 也支持按 `--resource-type` 精准移除。
- pattern 匹配规则：`"*"` 匹配所有；含 `*` 时按 glob 匹配（不锚定开头、锚定结尾，忽略 query/hash）；不含 `*` 时按子串匹配。

### network offline

通过 CDP `Network.emulateNetworkConditions` 切换当前 tab 的离线仿真状态：

```bash
bb-browser network offline on --tab 8c08     # 开启离线模式
bb-browser network offline off --tab 8c08    # 恢复在线模式
```

### network unroute

```bash
# 移除指定规则
bb-browser network unroute "*analytics*" --tab 8c08

# 移除所有规则
bb-browser network unroute --tab 8c08
```

### network clear

```bash
# 清空请求记录（重新开始监控）
bb-browser network clear --tab 8c08
```

### API 逆向工程工作流

network + eval 的组合，用于发现网站内部 API：

```bash
# 1. 清空旧记录
bb-browser network clear --tab 8c08

# 2. 刷新页面触发请求
bb-browser reload --tab 8c08

# 3. 查看 API 请求（过滤 + 完整体）
bb-browser network requests "api" --with-body --json --tab 8c08
#    注意：若目标是提交类 POST，且提交后会 reload/跳转，务必在导航前执行本命令；
#    导航后旧响应体可能只剩 bodyError（见上文「响应体丢失」）。

# 4. 找到目标 API 后，用 eval + fetch 验证
bb-browser eval "fetch('/api/discovered-endpoint').then(r=>r.json())" --tab 8c08

# 5. 确认可行后，编写 site adapter
# 参见 adapter-development.md
```

### --tab 与增量查询

网络事件按 tab 隔离，`--since <seq>` 只返回新事件：

```bash
bb-browser network requests --tab 8c08
bb-browser network requests --since last_action --tab 8c08   # 只看上一次操作之后的
bb-browser network requests --since 42 --tab 8c08            # 从指定 seq 之后
```

> `--since last_action` 以该 tab 最近一次 `recordAction` 的 seq 为阈值（`packages/daemon/src/tab-state.ts:267-320` `getNetworkRequests()`，其中 `--since`/`last_action` 解析在 L277-281）。非法值（既不是有限数字也不是 `last_action`）会被 daemon 拒绝：`Invalid since: expected a finite number or "last_action", got ...`。
> `trace events` 的 `--since` 只接受数字 seq（传 `last_action` 会被当成非数字阈值 0）。

### CDP 浏览器文件下载（`download`）

除了按 URL 或 `<img>` ref 直接下载图片（10MB 上限），`download` 还支持捕获浏览器触发的文件下载（通过 CDP 下载事件监控）：

```bash
# 点击非图片 ref（如下载按钮/链接），自动等待并捕获下载文件
bb-browser download @5 ./export.csv --timeout 30000 --tab 8c08

# 若下载已由其他操作（如 click / eval）触发，等待下载完成并保存到目标路径
bb-browser download wait ./report.pdf --timeout 30000 --since last_action --tab 8c08

# 查看当前 tab 记录的下载事件（支持 --since <seq|last_action>）
bb-browser download list --tab 8c08
```

### console / errors / cookies / source / trace / record 补充

- `console [--clear]`、`errors [--clear]`：查看或清空控制台消息/JS 错误；支持 `--since <seq|last_action>`，文本输出末尾打印 `cursor: <n>` 便于增量查询。CLI 目前未将 `--filter`/`--limit` 透传给这两个命令。
- `cookies --filter <str>`：按 cookie 名或域名子串过滤（daemon 侧实现）。
- `source grep <pattern>`：在已加载的外部 JS 源码中按正则（不区分大小写）逐行搜索，截断 200 字符显示；无匹配时打印 `No matches found for "..."` 并以 0 退出。
- `trace`：统一录制操作、网络、导航、控制台消息与 JS 错误时间线（`--tab` 可选）：
  - `bb-browser trace start [--screenshots] [--snapshots] [--tab <id>]`：开始录制；加 `--screenshots` / `--snapshots` 可为每个操作自动采集视口截图或可访问性快照。
  - `bb-browser trace events [--type action|request|response|navigation|console|error] [--filter <str>] [--limit <n>] [--exclude-static] [--since <seq>] [--tab <id>]`：查询时间线（`--since` 仅接受数字 seq）。
  - `bb-browser trace body <requestId> [--tab <id>]`：获取某条请求的请求体/响应体。
  - `bb-browser trace stop [path]` / `bb-browser trace export [path]`：停止录制（数据保留）或导出为 `.zip` / `.json` 时间线包。
  - `bb-browser trace status`：查看录制状态与缓冲事件数。
- `record`：通过 CDP `Page.startScreencast` + 宿主机 `ffmpeg` 录制标签页屏幕视频（`.webm` 或 `.mp4`，`--tab` 可选）：
  ```bash
  bb-browser record start ./demo.webm --cursor --tab 8c08   # 开始录屏（--cursor 绘制光标指示器；省略路径默认写入 PINIX_HOME/data/browser/recordings/*.webm）
  bb-browser record status --tab 8c08                       # 查看录屏状态、帧数与时长
  bb-browser record stop --tab 8c08                         # 停止录屏并封装输出视频
  ```
