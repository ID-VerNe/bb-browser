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

# 拦截请求（mock 响应）
bb-browser network route "*/api/user" --body '{"mock":"data"}' --tab 8c08

# 移除指定拦截规则
bb-browser network unroute "*analytics*" --tab 8c08

# 移除所有拦截规则
bb-browser network unroute --tab 8c08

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
bb-browser network requests --with-body --tab 8c08

# 排除静态资源 + 增量
bb-browser network requests --exclude-static --since <seq> --tab 8c08

# 按 HTTP 方法 / 状态码过滤
bb-browser network requests --method GET --status 4xx --tab 8c08

# 组合使用
bb-browser network requests "api" --with-body --json --tab 8c08
```

可用查询选项（`node dist/cli.js network --help`）：位置参数 `filter`、`--with-body`、`--exclude-static`（跳过 `/_next/static/` 及 js/css/图片/字体/map 等静态扩展名）、`--method <method>`、`--status <code|4xx|5xx>`、`--since <seq|last_action>`。`--json` 返回 `{ result: { networkRequests, pendingRequests, tab, cursor } }`。

> 注：CLI 当前传给 daemon 的位置参数过滤可用（`bb-browser network requests "api" --tab 8c08`）；全局 `--filter` 和 `--limit` 旗标在 `network requests` 上尚未接入（`packages/cli/src/index.ts` 的 `case "network"` 只读取了 `--abort`/`--body`/`--method`/`--status`/`--with-body`/`--exclude-static` 与全局 `--since`）。过滤请用位置参数。

输出格式（文本模式，`packages/cli/src/commands/network.ts:101-133`）：
```
网络请求 (1 条):

GET https://api.example.com/data
  类型: Fetch, 状态: 200 OK
  请求头: 5, 响应头: 8        # --with-body 时显示
  请求体: {"query":"test"}    # --with-body 时显示（无请求体则省略）
  响应体: {"result":[...]}    # --with-body 时显示（无响应体则省略）
```
HTTP/2 响应若没有 reason phrase，`statusText` 为空，同理实际只显示 `200 `（代码为 `${req.status} ${req.statusText || ''}`）。
`--with-body` 文本模式下，请求体/响应体超过 200 字符会被截断并标注 `…（已截断，共 N 字符，用 --json 查看完整内容）`（`BODY_PREVIEW_CHARS = 200` / `formatBodyPreview`，见 `packages/cli/src/commands/network.ts:9-17`）。

说明：
- 状态值为 `pending`（未完成）、`FAILED (<reason>)`（失败）或 `<status> <statusText>`。
- 无记录时输出 `没有网络请求记录` 并提示使用 `network requests` 会自动开始监控。

### network route 详解

拦截匹配 URL 的请求（CDP Fetch domain，懒启用：没有规则时零开销；最后一条规则移除时自动 `Fetch.disable`）：

```bash
# 阻止广告/追踪请求
bb-browser network route "*analytics*" --abort --tab 8c08

# Mock API 响应（用于测试，默认 200，可用 --status 指定状态码）
bb-browser network route "*/api/user" --body '{"name":"test","role":"admin"}' --tab 8c08
bb-browser network route "*/api/error" --body '{"error":"boom"}' --status 500 --tab 8c08

# 添加多条规则
bb-browser network route "*tracker*" --abort --tab 8c08
bb-browser network route "*/api/config" --body '{"feature_flag":true}' --tab 8c08
```

pattern 匹配规则：`"*"` 匹配所有；含 `*` 时按 glob 匹配（不锚定开头、锚定结尾，忽略 query/hash）；不含 `*` 时按子串匹配。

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

### console / errors / cookies / source / trace 补充

- `console [--clear]`、`errors [--clear]`：查看或清空控制台消息/JS 错误；支持 `--since <seq|last_action>`。注意 CLI 目前未把 `--filter` / `--limit` 传给这两个命令（`packages/cli/src/index.ts` 的 `case "console"` / `case "errors"`）。
- `cookies --filter <str>`：按 cookie 名或域名子串过滤（daemon 侧实现，`packages/daemon/src/command-dispatch.ts:2945-2968`）。
- `source grep <pattern>`：在已加载的外部 JS 源码中按正则（不区分大小写）逐行搜索，截断 200 字符显示；无匹配时打印 `No matches found for "..."` 并以 0 退出。
- `trace start [--tab <tabId>]`：`--tab` 可选；不传时录制所有当前及后续打开的 tab，传 `--tab` 时只录制指定 tab 及其打开的 tab。`trace events` 支持 `--type <action|request|response|navigation>`、`--filter`、`--limit`、`--exclude-static`、`--since <seq>` 和 `--tab`。`trace stop` 后数据保留仍可查询，`trace start` 开新 session。
