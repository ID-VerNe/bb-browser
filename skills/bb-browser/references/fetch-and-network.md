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
```

### 关键约束

| 约束 | 说明 |
|------|------|
| `--tab` 必填 | 用 `--tab <tabId>` 或 `--domain <host>` 定位执行上下文 |
| 不支持顶层 `await` | 内部是 `awaitPromise: true`，写成 `.then(...)` 链即可等待结果 |
| 相对路径基于 tab 的 origin | `/api/me.json` 就是当前页面域下的路径 |
| 受页面 CORS 约束 | 跨域请求需目标站点允许，浏览器内不发同源外的裸请求 |
| 返回值大小 | 长文本先 `slice()`，再用 `--json` 输出便于解析 |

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
# 查看所有请求
bb-browser network requests --tab 8c08

# 按关键词过滤（匹配 URL）
bb-browser network requests "api" --tab 8c08

# 也可以用 --filter
bb-browser network requests --filter "api" --tab 8c08

# 包含请求/响应体（文本模式仅预览前 200 字符；完整内容加 --json）
bb-browser network requests --with-body --tab 8c08

# 排除静态资源 + 增量
bb-browser network requests --exclude-static --since <seq> --tab 8c08

# 组合使用
bb-browser network requests "api" --with-body --json --tab 8c08
```

输出格式：
```
GET https://api.example.com/data
  类型: fetch, 状态: 200 OK
  请求头: 5, 响应头: 8        # --with-body 时显示
  请求体: {"query":"test"}    # --with-body 时显示
  响应体: {"result":[...]}    # --with-body 时显示
```
`--with-body` 文本模式下，请求体/响应体超过 200 字符会截断并标注 `…（已截断，共 N 字符，用 --json 查看完整内容）`。

### network route 详解

拦截匹配 URL 的请求：

```bash
# 阻止广告/追踪请求
bb-browser network route "*analytics*" --abort --tab 8c08

# Mock API 响应（用于测试）
bb-browser network route "*/api/user" --body '{"name":"test","role":"admin"}' --tab 8c08

# 添加多条规则
bb-browser network route "*tracker*" --abort --tab 8c08
bb-browser network route "*/api/config" --body '{"feature_flag":true}' --tab 8c08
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
```
