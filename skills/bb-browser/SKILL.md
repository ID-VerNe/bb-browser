---
name: bb-browser
description: 所有需要浏览器的操作都用这个工具。通过真实浏览器 + 用户登录态访问任意网页、内部系统、登录后页面，执行信息获取、表单填写、点击、数据提取、截图、测试与自动化。也用于打开/调试本地开发页面，以及 site 系统（50 个平台一键调用，以 `bb-browser site list` 为准）、带登录态的 fetch、网络请求拦截与 mock、操作录制等高级功能。
allowed-tools: Bash(bb-browser:*)
---

# bb-browser - 信息获取与浏览器自动化

## 首次使用

首次操作直接 `bb-browser open <目标URL>` 即可：**不需要**先打开某个固定页面（如 localhost:8000）。
- 若个人 Chrome 已开启远程调试（`DevToolsActivePort` 或本地 `9222`），bb-browser 会**优先自动附加到个人 Chrome**，直接复用已有登录态。
- 若未开启个人 Chrome 远程调试，bb-browser 会自动启动一个可见的持久化托管 Chrome 窗口（`~/.bb-browser/browser/user-data`）并在 stderr 输出一次性提示；需要登录的网站在该窗口登录一次即可持久保存，运行 `bb-browser status` 可查看当前连接的 CDP 端点、模式（`external` / `detached` / `child`）与 profile 路径。

## 核心价值

通过真实浏览器（附加个人 Chrome 或持久化托管窗口），可以获取：
- 公域信息：任意公开网页、搜索结果、新闻资讯
- 私域信息：内部系统、企业应用、登录后页面、个人账户数据

还可以代替用户执行浏览器操作：表单填写、按钮点击、数据提取、截图保存、批量操作。

运行在真实浏览器中，复用个人 Chrome 或持久化托管 profile 的登录态，不触发反爬检测。

## 快速开始

`open` 会返回 tabId（4 位短 ID，如 `8c08`）。**除 `open` / `batch` / `tab` / `session` / `auth`（`auth login` 需 `--tab`）/ `site` / `daemon` / `config` / `guide` / `star` / `status` / `trace` / `record` 外，其余命令都必须带 `--tab <tabId>`，否则报 `Missing --tab`；`eval` 可用 `--domain <host>` 代替 `--tab`。**

```bash
bb-browser open <url>                   # 打开页面，输出里带 tabId（如 8c08）
bb-browser snap -i --tab 8c08           # 获取可交互元素（返回 ref，输出形如 [ref=0]）
bb-browser click @5 --tab 8c08          # 点击元素
bb-browser fill @3 "text" --tab 8c08    # 填写输入框
bb-browser close --tab 8c08             # 完成后关闭 tab
```

> **Windows PowerShell（`pwsh`）注意**：`@` 会被当作 splatting/数组语法，`@ref` 必须用单引号包裹，否则会报「缺少 ref 参数」。在 PowerShell 下把上面的命令写成 `bb-browser click '@5' --tab 8c08`、`bb-browser fill '@3' "text" --tab 8c08`；bash/zsh 与 cmd 可直接写 `@5`。

拿不准 tabId 时先跑 `bb-browser tab list`。

## Site 系统 — 把任何网站变成命令行 API

site 系统是 bb-browser 的核心特性，通过 adapter 将网站功能 CLI 化，覆盖 50 个平台（2026-12-23 实测 `bb-browser site list --json`：50 个平台 / 146 条记录，含 `twitter/_helper`、`xueqiu/_helper` 两个内部 helper；以 `bb-browser site list` 为准）。site 命令不需要 `--tab`。

```bash
# 常用命令
bb-browser site list                          # 列出所有 adapter
bb-browser site search <query>                # 搜索 adapter
bb-browser site <name> [args...]              # 运行 adapter
bb-browser site update                        # 更新社区 adapter 库

# 使用示例
bb-browser site twitter/search "Claude Code"  # 搜索推文
bb-browser site zhihu/hot                     # 知乎热榜
bb-browser site github/repo owner/repo        # 仓库信息
bb-browser site youtube/transcript --tab <id>  # 获取字幕（tab 须在 YouTube 视频播放页；可选 lang 参数）
bb-browser site reddit/thread <url>           # 帖子详情
bb-browser site eastmoney/stock "茅台"         # 股票查询
bb-browser site weibo/hot                     # 微博热搜
bb-browser site arxiv/search "transformer"    # 论文搜索
```

adapter 自动处理 tab 管理（查找匹配域名的 tab 或新建），自动检测登录错误并提示。

详细用法和完整列表：参见 [references/site-system.md](references/site-system.md)
创建自定义 adapter：参见 [references/adapter-development.md](references/adapter-development.md)

## 带登录态的请求（eval + fetch）

CLI **没有独立的 `fetch` 子命令**。需要带 Cookie / 登录态发请求时，在页面上下文里用 `eval` 执行 `fetch`：

```bash
# GET，返回 status
bb-browser eval "fetch('/api/me.json').then(r=>r.status)" --tab 8c08

# GET，取响应文本 / JSON（自动等待 Promise 完成）
bb-browser eval "fetch('/api/me.json').then(r=>r.json())" --tab 8c08
bb-browser eval "fetch('/api/list').then(r=>r.text()).then(t=>t.slice(0,2000))" --tab 8c08

# POST
bb-browser eval "fetch('/api/x',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({k:'v'})}).then(r=>r.json())" --tab 8c08
```

注意：
- `eval` 支持 `Promise`（内部 `awaitPromise=true`），但**不支持顶层 `await`**，要写成 `.then(...)` 链
- 相对路径基于该 tab 的 origin；跨域请求受页面 CORS 约束
- `eval` 可用 `--tab <id>` 或 `--domain <host>` 定位（二选一，必填）

详细用法：参见 [references/fetch-and-network.md](references/fetch-and-network.md)

## Tab 管理规范

操作完成后必须关闭自己打开的 tab。tabId 从 `open` 的输出或 `bb-browser tab list` 获取（形如 `8c08`，不是序号）。

```bash
# 单 tab 场景
bb-browser open https://example.com       # 打开新 tab，记下 tabId
bb-browser snap -i --tab 8c08
bb-browser click @5 --tab 8c08
bb-browser close --tab 8c08                # 完成后关闭

# 多 tab 场景：每个 tab 用自己的 tabId 分别操作
bb-browser open https://site-a.com         # tabId: 8c08
bb-browser open https://site-b.com         # tabId: 343f
bb-browser snap -i --tab 8c08
bb-browser snap -i --tab 343f
bb-browser close --tab 8c08
bb-browser close --tab 343f

# 在已有 tab 里导航（不新建）
bb-browser open https://example.com --tab 8c08   # 在指定 tab 打开
bb-browser goto https://example.com/next --tab 8c08  # 保持上下文跳转
```

`tab` 有三个子命令：`tab list`、`tab new [url]`、`tab select <ref>`。日常操作用 `--tab` 指定 tab；只有需要让 Chrome 把某个 tab 变成前台活动 tab 时才用 `tab select`（窗口位置通常会还原、失败时 CLI 会提示，焦点不会还原）。它只保证切活动 tab，不保证离屏窗口下的页面变成 `visible` 或可交互：响应里的 `visibility` / `warning` 会明确回报这一点，需要可靠输入时仍走 `click` 的 hidden 兜底。没有 `tab close <index>`，关 tab 用 `close --tab <id>`。

## 核心工作流

1. `open` 打开页面，拿到 tabId
2. `snap -i --tab <id>` 查看可操作元素（返回 ref，快照中显示为 `[ref=<n>]`）
3. 用 ref（`@<n>` 或 `<n>`）执行操作（`click` / `fill` 等，均带 `--tab`）
4. 页面变化后重新 `snap -i`
5. 任务完成后 `close --tab <id>` 关闭 tab

## 命令速查

### 导航与批处理

```bash
bb-browser open                           # 创建 about:blank 空白标签页（用于先配置 route/dialog 再 goto）
bb-browser open <url>                     # 打开 URL（新 tab，返回 tabId）
bb-browser open <url> --tab <id>          # 在指定 tab 打开（传 --tab 时不可省略 URL）
bb-browser goto <url> --tab <id>          # 在当前 tab 导航（保持上下文）
bb-browser back --tab <id>                # 后退
bb-browser forward --tab <id>             # 前进
bb-browser reload --tab <id>              # 刷新
bb-browser close --tab <id>               # 关闭 tab

# 批处理（单次 CLI 调用 + 单次 daemon POST /batch，自动把 open 返回的 tabId 传给后续省略 --tab 的步骤）
bb-browser batch "open" "network route *analytics* --abort" "goto https://example.com" "snap -i"
bb-browser batch --stdin --json           # 从 stdin 读取（JSONL 请求对象/参数数组或每行一条命令）
bb-browser batch "click @1" "snap -i" --tab <id> --continue-on-error --timeout 30000
```

`batch` 默认遇错即停（加 `--continue-on-error` 可继续执行后续步骤），单批最多 100 步、默认总超时上限 300s；不允许在批处理内调用 `batch` / `daemon` / `shutdown` / `config` / `guide` / `star` / `status`。

### 快照

```bash
bb-browser snap --tab <id>              # 完整页面结构
bb-browser snap -i --tab <id>           # 只显示可交互元素（推荐；输出形如 [ref=0]）
bb-browser snap -c --tab <id>           # 紧凑输出（省略 <tag> 标签后缀并缩短文本截断长度）
bb-browser snap -d 3 --tab <id>         # 限制树深度为 3 层
bb-browser snap -s ".main" --tab <id>   # 限定 CSS 选择器范围
bb-browser snap --json --tab <id>       # JSON 格式输出
bb-browser snap -i --tab <id> --wait-for "document.querySelectorAll('input').length > 0" --wait-network-idle --timeout 10000
# 选项可组合：bb-browser snap -i -c -d 5 --tab <id>
```

### 元素交互

```bash
bb-browser click @5 --tab <id>             # 点击
bb-browser click @5 --tab <id> --wait-for "document.querySelector('#new-secret')" --wait-network-idle --timeout 10000  # 点击后等导航/渲染
bb-browser hover @5 --tab <id>             # 悬停
bb-browser fill @3 "text" --tab <id>       # 清空并填写
bb-browser type @3 "text" --tab <id>       # 追加输入（不清空）
bb-browser check @7 --tab <id>             # 勾选复选框
bb-browser uncheck @7 --tab <id>           # 取消勾选
bb-browser select @4 "option" --tab <id>   # 下拉选择
bb-browser upload @2 /path/file.png --tab <id>              # 上传单个本地文件
bb-browser upload @2 /a.jpg /b.jpg --tab <id>               # 上传多个文件
bb-browser upload "input[type=file]" /path/file --tab <id>  # 按 CSS 选择器上传（匹配多个默认第 0 个并警告）
bb-browser upload "input[type=file]" /path/opt.pdf --tab <id> --nth 1  # 选择第 2 个匹配（0 起始）
bb-browser press Enter --tab <id>          # 按键
bb-browser press Control+a --tab <id>      # 组合键（Ctrl/Meta/Alt/Shift 别名均可，大小写不敏感）
bb-browser press Ctrl+V --tab <id>         # 粘贴组合（合成事件不保证原生粘贴，见下方说明）
bb-browser clipboard read --tab <id>       # 读取页面剪贴板文本（需安全上下文 https/localhost）
bb-browser clipboard write "text" --tab <id>  # 写入页面剪贴板文本
bb-browser scroll down --tab <id>          # 向下滚动（默认 300px）
bb-browser scroll up 500 --tab <id>        # 向上滚动 500px
bb-browser scroll down 400 -s ".list" --tab <id>  # 滚动指定容器
bb-browser scroll into-view @5 --tab <id>  # 将元素滚动到视口中央（也支持 CSS 选择器）
```

`fill` / `type` 会先校验焦点落地（若 ref 指向 React-Select 等非聚焦外层容器，会自动解析内部可编辑输入框，含 Shadow DOM）；对 `date` / `time` / `month` / `week` / `datetime-local` / `range` / `color` 等 HTML5 直接赋值型 `<input>` 通过原生 setter 赋值并派发 `input`/`change` 事件，其余文本控件走 `Input.insertText`。

`select` 会校验目标是未禁用的原生 `<select>` 且目标 `<option>`（及所属 `<optgroup>`）存在且未禁用，使用原生 `HTMLSelectElement.prototype.value` setter 赋值并派发 `input`/`change` 事件，回读确认值匹配（找不到选项时在报错中列出可用值）。

`check` / `uncheck` 会触发真实页面事件切换状态（原生 `input[type=checkbox|radio]` 与带 `aria-checked` 的 ARIA 控件（如 `role=checkbox/switch/radio`）走 `click()`；非 `input` 且暴露 boolean `.checked` 属性的自定义元素回退赋值；取消勾选 radio 直接清空 `.checked`），随后回读 `checked` / `aria-checked`（最多等约 800ms 兼容 React 等异步更新）。元素不可勾选（如文本框、普通按钮）或状态未变为目标值（受控回弹、disabled、节点被重渲染替换）时报错并返回非零退出码，不会静默报「已勾选」；`--json` 失败时同样非零退出。

`upload` 支持 `ref`、CSS 选择器或 `-s/--selector`。被自定义 Upload 按钮遮挡/隐藏、且无 `id`/`name` 的 `input[type=file]` 不会出现在 `snap -i` 中，直接用选择器即可；同页存在多个匹配时**默认取第 0 个并在 stderr 警告**，用 `--nth <index>`（0 起始）指定其他匹配，例如 `bb-browser upload 'input[type=file]' /path/file.pdf --tab <id> --nth 1` 选第二个上传区。`--nth` 只能与 CSS 选择器一起使用；目标为 label 或包含 `input[type=file]` 的容器时会自动解析到其中的文件输入框。

#### press 组合键与粘贴限制

`press` 支持修饰键组合，修饰键别名大小写不敏感：`Control`/`Ctrl`、`Meta`/`Cmd`/`Command`、`Alt`/`Option`、`Shift`，例如 `Control+a`、`ctrl+shift+p`、`Meta+V`、`Shift+Tab`、`Alt+...`。daemon 会按真实顺序派发修饰键 down/up 并带上 CDP modifiers 位掩码；**带 Ctrl/Alt/Meta 的组合不会再发 `char` 事件**，因此 `Control+V` 不会被当成字面字符 `V` 输入。

但要注意：**CDP 合成按键不保证触发浏览器原生剪贴板粘贴**，离屏/后台窗口下尤其不可靠；页面上下文里的 `navigator.clipboard.readText()` 也常因剪贴板权限或焦点被拒（`NotAllowedError`），不能当作可行的粘贴方案。`press Ctrl+V` 成功时响应可能带 `warning`（CLI 文本模式打印到 stderr，`--json` 下在 `result.warning`）。需要把已知文本可靠写入输入框时：

1. 优先 `bb-browser fill @<ref> "<text>" --tab <id>`（底层 `Input.insertText`，会触发正常输入事件）；
2. 若目标是 React 等受控组件、`fill` 后值被回弹或框架状态未更新，用下方「native setter + input 事件」在页面内赋值。

#### 敏感值跨 tab 传值（localStorage 中转 + 用后即删）

当 token/密码等敏感值需要从一个同源 tab 搬到另一个 tab 的表单时，**不要把明文写进命令行参数、`eval` 返回值、`get value`、`snap`、截图、network/trace 日志**（这些都会进终端输出或记录）。可行模式：在源 tab 页面内用正则从 `innerHTML` 提取并写入 `localStorage`，**只回传长度等非敏感元数据**；目标 tab 读取后立即删除，并在同一脚本里完成赋值。

源 tab（提取 + 暂存，返回里只有长度）。**正则必须带捕获组**，否则 `m[1]` 是 `undefined`，会把字符串 `"undefined"` 写进存储；不确定分组时用 `m[1] ?? m[0]` 兜底（无捕获组时取整个匹配）：

```bash
bb-browser eval "(() => {
  // 把 <TOKEN_PATTERN_WITH_GROUP> 换成带捕获组的正则，例如 /token=([A-Za-z0-9._-]{8,})/
  const m = document.documentElement.innerHTML.match(/<TOKEN_PATTERN_WITH_GROUP>/);
  const value = m ? (m[1] ?? m[0]) : null;
  if (!value) return { found: false };
  localStorage.setItem('__tmp_token', value);
  return { found: true, length: value.length };
})()" --tab <idA>
```

目标 tab（读取 → native setter 赋值 → 用后即删；返回同样只有长度/状态）：

```bash
bb-browser eval "(() => {
  const KEY = '__tmp_token';
  const value = localStorage.getItem(KEY);
  if (value === null) return { ok: false, reason: 'missing' };
  const el = document.querySelector('textarea#target');
  if (!el) { localStorage.removeItem(KEY); return { ok: false, reason: 'no-element' }; }
  try {
    // React 受控组件会在元素上覆盖 value 的 setter，必须取原型上的原生 descriptor。
    const proto = el.tagName === 'TEXTAREA'
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return { ok: true, length: value.length };
  } finally {
    localStorage.removeItem(KEY); // 无论赋值成功与否都删除中转值
  }
})()" --tab <idB>
```

如果源 tab 已写入、但目标 tab 中途崩溃/放弃，中转值会残留在 `localStorage`。在任意同源 tab 用下面的命令清理（不回显内容）；也可以给中转值加时间戳，读取时过期即删：

```bash
bb-browser eval "localStorage.removeItem('__tmp_token'); ({ cleared: true })" --tab <idA>
```

要点：

- 仅适用于**同源** tab（`localStorage` 按 origin 隔离）；跨源不能用此通道，应走带登录态的页面内请求或其他安全密钥交换。
- 密钥不要出现在 `eval` 脚本文本里（会进 shell 历史/进程参数/trace）；脚本只包含提取规则，提取到的值留在页面存储中。
- `finally` 里 `removeItem`，保证赋值失败或脚本异常时中转值也不残留；崩溃遗留用上面的清理命令处理。
- **不要用 `snap` 或 `get value` 核对密钥。** `get value` 读取表单控件的实时 `.value` 且**不做密钥脱敏**，会把敏感值原样回显到终端/日志；`snap` 会把识别为密码/密钥的字段（password 类型、secret/token 等元数据）脱敏成长度标记，但通用文本框等未命中规则的控件不扫描值、仍可能显示明文，因此也不能当作可靠的长度核对手段。需要确认赋值结果时，只用目标脚本已经返回的 `{ ok, length }`，或在页面内只读取长度/是否非空（不返回明文）：

```bash
bb-browser eval "(() => {
  const el = document.querySelector('textarea#target');
  return el ? { length: el.value.length, nonEmpty: el.value.length > 0 } : { missing: true };
})()" --tab <idB>
```

### 获取信息

```bash
bb-browser get text @5 --tab <id>           # 获取元素文本
bb-browser get url --tab <id>               # 获取当前 URL（处于 iframe 时返回活动 frame 的 URL）
bb-browser get title --tab <id>             # 获取页面标题
bb-browser get value @3 --tab <id>          # 获取表单控件实时 .value（非表单元素回退 value 属性）
bb-browser get html @5 --tab <id>           # 获取元素 outerHTML
bb-browser get attr href @2 --tab <id>      # 获取元素任意 HTML 属性
bb-browser get count ".item" --tab <id>     # 统计 CSS 选择器匹配数量（也支持 -s）
bb-browser get box @5 --tab <id>            # 获取元素边界框 x/y/width/height（支持 ref 或选择器）
```

### Tab 与隔离会话管理

```bash
bb-browser tab list                         # 列出所有 tab（含 tabId、当前标记 *）
bb-browser tab new [url]                    # 新建 tab，输出短 ID
bb-browser tab new [url] --isolated-context <name>  # 在独立 CDP BrowserContext 中新建 tab
bb-browser tab select <ref>                 # 切到该活动 tab（不保证离屏窗口下 visible/可交互），ref 可用 tabId / 全 ID / 索引
bb-browser session list                     # 列出活跃的命名隔离会话及 tab 数
bb-browser session close <name>             # 关闭指定会话的全部 tab 并销毁其 BrowserContext
bb-browser session close-all                # 关闭所有隔离会话
```

使用全局 `--session <name>`（或环境变量 `BB_BROWSER_SESSION`，名称匹配 `[a-zA-Z0-9_-]+`、最长 64 字符）可将多 Agent 操作隔离在各自的 CDP BrowserContext 中，Cookie/Storage/Tab 互不串扰。

### 截图

```bash
bb-browser screenshot --tab <id>                     # 截图（自动保存到系统临时目录）
bb-browser screenshot path.png --tab <id>            # 截图到指定路径
bb-browser screenshot full.png --full --tab <id>     # 整页截图（包含视口外内容）
bb-browser screenshot ann.png --annotate --tab <id>  # 在截图上叠加可交互元素编号并输出 ref 图例（同步填充 refs 可直接 click/fill）
bb-browser screenshot ready.png --wait-for "document.querySelector('#app')?.textContent === 'ready'" --wait-network-idle --timeout 10000 --tab <id>
```

`screenshot --json` 输出 `{ result: { screenshotPath, tab, fullPage, annotated?, snapshotData? } }`（不向 stdout 输出巨型 base64）。`--wait-for <js>`、`--wait-network-idle`（连续 500ms 无在途请求）和 `--timeout <ms>`（默认 5000）适用于 `screenshot`、`snap`、`open`、`click`；`press` 支持 `--wait-for`/`--timeout`。`bb-browser <command> --help` 可查看单命令选项；沙箱会清理后台进程时用 `bb-browser daemon --foreground`（或 `daemon run`）前台托管 daemon。

### 下载图片与浏览器文件下载

```bash
bb-browser download https://example.com/photo.jpg ./photo.jpg --tab <id>  # 按 URL 下载图片（上限 10MB）
bb-browser download @3 ./hero.png --tab <id>                              # <img> ref 下载原图；非图片 ref 点击并捕获浏览器下载
bb-browser download wait ./report.pdf --timeout 30000 --tab <id>          # 等待当前 tab 的浏览器下载完成并保存到指定路径（支持 --since）
bb-browser download list [--since <seq>] --tab <id>                       # 查看已记录的浏览器下载列表
```

输出路径按当前工作目录解析。该命令对 Hub 远程调用默认拒绝，只能用本地 CLI。

### 等待页面加载

CLI **没有独立 `wait` 命令**。`snap`、`open`、`click`、`screenshot` 支持 `--wait-for <js>` 轮询页面条件和 `--wait-network-idle`（连续 500ms 无在途请求），`press` 支持 `--wait-for`/`--timeout`；等待超时会失败且不会继续执行快照、点击后的观察或截图。导航触发的执行上下文销毁错误会在超时前自动重试。

`open` 的等待发生在新标签页已创建之后：超时不会自动关闭该 tab，错误仍会带回它的 ID——`--json` 为 `error.tab`（完整 target id 不同时另有 `error.tabId`），文本模式在 `tab: <id>` 行给出。可用该 ID 继续等待/检查，或 `bb-browser close --tab <id>` 关闭。

GitHub 等前端 hydration 页面点击导航后标题已变、但输入框尚未渲染时，优先在 `snap` 前等待目标元素：

```bash
bb-browser click '@new-secret' --tab <id> \
  --wait-for "document.querySelectorAll('input').length > 0" \
  --wait-network-idle --timeout 10000
bb-browser snap -i --tab <id>

# 也可以让 snap 自己等待，避免在两个命令之间手工 sleep
bb-browser snap -i --tab <id> \
  --wait-for "document.querySelectorAll('input').length > 0" \
  --wait-network-idle --timeout 10000
```

其他场景仍可用 shell `sleep` 加 `snap` 轮询：

```bash
sleep 2 && bb-browser snap -i --tab <id>      # 等 2 秒再看结构
bb-browser snap -s ".result-list" --tab <id>  # 或直接看目标容器是否出现
```

### JavaScript

```bash
bb-browser eval "document.title" --tab <id>             # 执行 JS
bb-browser eval "window.scrollTo(0, 1000)" --tab <id>   # 滚动到指定位置
bb-browser eval "document.title" --domain example.com   # 按域名路由
bb-browser eval "(async()=>{await new Promise(r=>setTimeout(r,45000));return 'done'})()" --tab <id> --timeout 60000  # 默认 30s，--timeout 可覆盖
```

`eval` 默认执行超时 30000ms，可用 `--timeout <ms>` 覆盖单条命令预算，或用 `BB_BROWSER_TIMEOUT` 修改默认值（上限 2147483647ms）。超时报错会给出实际生效的阈值、调大方式，并提示脚本可能仍在页面运行、可能已产生部分副作用——重试前先用 `eval`/`snap` 核查页面状态，避免重复写入。

`eval` 在当前 tab 的页面全局词法作用域中执行：顶层 `const`/`let`/`class` 声明会持久保留到该 tab（AJAX 局部刷新不重置），同一 tab 再次声明同名标识符会报 `SyntaxError: Identifier '...' has already been declared`（错误输出会附带提示）。独立调用建议用 IIFE 包裹（如 `bb-browser eval "(() => { const c = document.querySelector('#box'); return c.textContent; })()" --tab <id>`），或加 `--scoped` 让本次脚本在隔离的函数作用域中执行（顶层 `const`/`let`/`class`/`var` 不残留，支持 `--args`、Promise 与表达式返回值）：

```bash
bb-browser eval "const c = document.title; c" --tab <id> --scoped   # 每次调用独立作用域，可重复声明同名 const
```

### Frame 切换（含跨域 OOPIF）

```bash
bb-browser frame list --tab <id>           # 列出所有 frame（同源、跨域 OOPIF、嵌套；* 标记当前活动 frame）
bb-browser frame "#iframe-id" --tab <id>   # 按 CSS 选择器、元素 ref（@3）、name 或 URL 切换
bb-browser frame main --tab <id>           # 返回主 frame
```

`frame <target>` 同时支持同源 iframe 与跨域 OOPIF（通过 CDP 子会话路由）。切换后，`snap`、`eval`、`get` 以及 `click`/`fill`/`type`/`check`/`uncheck`/`select`/`scroll`/`upload` 等操作都会路由到该活动 frame；切换 frame 或返回主 frame 时会清空旧 `refs`，需重新 `snap`。若活动 frame 被移除或发生导航，`activeFrameId` 会自动重置，下一条命令会明确报错提示重新 `frame` 或 `frame main`，不会静默回落到主文档。

### 对话框处理

daemon 默认启用**自动对话框保护**（`autoDialog = true`）：未装配处理器时，`alert` 与 `beforeunload` 会自动接受以防阻塞渲染线程，并在下一条命令的响应 `warning` 中提示；`confirm` 与 `prompt` 不会自动接受，会保持待处理状态（`pendingDialog`），直到显式调用 `dialog accept` / `dialog dismiss`（可用 daemon 启动项 `--no-auto-dialog` 或 `BB_BROWSER_NO_AUTO_DIALOG=1` 关闭自动接受）。

`dialog accept` / `dismiss` 是「先 arm 再触发」语义：当前没有待处理对话框时只装配处理器，等下一次原生对话框弹出时自动处理；若已有待处理对话框则立即处理它。处理器在触发后保持生效，直到被新命令覆盖或调用 `dialog disarm` 解除。

```bash
bb-browser dialog status --tab <id>          # 查看待处理对话框、已装配处理器与自动接受状态
bb-browser dialog accept --tab <id>          # 装配接受处理器（或立即接受当前待处理对话框）
bb-browser dialog dismiss --tab <id>         # 装配取消处理器（或立即取消当前待处理对话框）
bb-browser dialog accept "text" --tab <id>   # 接受 prompt 对话框并输入文本
bb-browser dialog disarm --tab <id>          # 解除已装配处理器（不影响已打开弹窗）
```

### 网络、追踪与录屏

```bash
bb-browser network requests --tab <id>                     # 查看网络请求（文本末尾打印 cursor）
bb-browser network requests "api" --with-body --tab <id>   # 过滤 + 请求/响应体（文本只预览 200 字符，完整用 --json）
bb-browser network route "*analytics*" --abort --tab <id>  # 拦截并阻止请求
bb-browser network route "*/api/user" --body '{}' --status 200 --header "Content-Type: application/json" --resource-type Fetch --tab <id>
bb-browser network routes --tab <id>                       # 查看当前活跃的拦截规则
bb-browser network unroute "*analytics*" --tab <id>        # 移除指定规则（可配合 --resource-type；省略 pattern 移除全部）
bb-browser network offline on --tab <id>                   # 切换离线仿真（on | off）
bb-browser network clear --tab <id>                        # 清空请求记录
bb-browser console [--clear] [--since <seq>] --tab <id>    # 查看/清空控制台消息（末尾打印 cursor）
bb-browser errors [--clear] [--since <seq>] --tab <id>     # 查看/清空 JS 错误（末尾打印 cursor）
bb-browser cookies [--filter "session"] --tab <id>         # 查看/过滤页面 cookies
bb-browser source grep "api.example" --tab <id>            # 搜索已加载 JS 源码
bb-browser trace start [--screenshots] [--snapshots] [--tab <id>]  # 开始录制时间线（可选每步截图/快照）
bb-browser trace events --tab <id>                         # 查看时间线（支持 --type action|request|response|navigation|console|error）
bb-browser trace body <requestId> --tab <id>               # 取某请求的 response body
bb-browser trace stop [out.zip]                            # 停止录制（可选直接导出 .zip/.json，数据仍保留）
bb-browser trace export [out.zip]                          # 导出时间线包（.zip 或 .json）
bb-browser trace status                                    # 查看录制状态
bb-browser record start [out.webm] [--cursor] [--tab <id>] # 录制标签页屏幕视频（.webm/.mp4，需宿主机 ffmpeg）
bb-browser record stop [--tab <id>]                        # 停止录屏并输出文件路径/帧数/时长
bb-browser record status [--tab <id>]                      # 查看录屏状态
```

> ⚠ **响应体有时效（#358）**：`--with-body` 在查询时才调用 `Network.getResponseBody`。请求完成后若发生 `reload` 或导航，CDP 可能已回收该响应资源，此时 `responseBody` 缺失、只剩 `bodyError`（如 `No resource with given identifier found`），状态码等元数据仍在。请在提交/请求完成后、跳转前立即 `network requests <filter> --with-body --json` 查询，或在跳转前把响应体存文件；文本模式会显示原因与建议。详见 [references/fetch-and-network.md](references/fetch-and-network.md#响应体丢失bodyerror与导航时序)。

增量查询用 `--since <seq>`（`network` / `console` / `errors` / `download wait|list` 支持数字 seq 或 `last_action`；`trace events` 只接受数字 seq）。`console` / `errors` 的 `--clear` 清空对应记录；`network` 需用 `network clear` 子命令清空。

详细的 network / download / trace / record 高级用法：参见 [references/fetch-and-network.md](references/fetch-and-network.md)

### 加密凭证库与安全边界

#### AES-256-GCM 凭证库（`auth`）

在不向命令参数历史或日志暴露明文密码的前提下，按页面 origin 校验并自动填充登录表单：

```bash
# 保存凭证（密码可通过 --password、BB_AUTH_PASSWORD 环境变量或 stdin 传入）
printf '%s' "$PASS" | bb-browser auth save github --url https://github.com/login --username alice
# 可选自定义选择器：--username-selector / --password-selector / --submit-selector

bb-browser auth list                                       # 列出已保存 profile（不回显密码）
bb-browser auth login github --tab <id> [--no-submit]      # 校验当前 tab origin 匹配后填充并提交
bb-browser auth delete github                              # 删除 profile
```

凭证以 AES-256-GCM 加密存储在 `<BB_BROWSER_HOME || ~/.bb-browser>/vault.enc`（权限 `0600`），主密钥优先级：`BB_AUTH_VAULT_KEY` / `BB_BROWSER_VAULT_KEY` > 系统钥匙串（macOS Keychain / Linux `secret-tool`）> 同目录 `0600` 文件 `.vault.key`。

#### Daemon 安全隔离选项

启动 daemon 时可启用域名白名单与不可信内容边界（支持 CLI 标志或环境变量）：
- `--allowed-domains <list>` / `BB_ALLOWED_DOMAINS`：逗号分隔的允许域名白名单（精确主机名或 `*.domain` 通配子域名，如 `example.com,*.example.com`），阻断白名单外的导航与子资源请求。
- `--content-boundaries` / `BB_CONTENT_BOUNDARIES=1`：用每进程随机 CSPRNG nonce 边界包裹 `snap` / `get` / `eval` 返回的页面内容，降低提示词注入风险。

### 配置

```bash
bb-browser config                              # 查看本机配置（等同 config list）
bb-browser config get update-interval         # 查看更新检查间隔（默认 6h）
bb-browser config set update-interval 30m    # 设置更新检查间隔（<正整数><m|h|d>，范围 1m~30d）
bb-browser config unset update-interval       # 恢复默认 6h
```

`config` 不需要 `--tab`，也不需要 daemon。npm registry 更新检查间隔默认 6h，优先级为 `BB_BROWSER_UPDATE_INTERVAL` > `~/.bb-browser/config.json`（键 `updateInterval`）> 默认 `6h`；更新检查缓存仍为 `~/.bb-browser/update-check.json`。`--json` 返回 `{key,value,intervalMs,source,default,configPath,warning?}`（`packages/cli/src/commands/config.ts:47-123`、`packages/cli/src/settings.ts:20-233`）。自动更新失败重试仍固定 24 小时；自动更新安装成功后会停止正在运行的 daemon（下一条命令启动新版本，`packages/cli/src/auto-update.ts:620-626`）；CLI 复用 daemon 时若发现 `/status` 的 `version` 缺失或不一致也会自动重启（stderr 提示一次，`--json` 下静默，`packages/cli/src/daemon-manager.ts:188-221`）。`--no-auto-update`（或 `BB_BROWSER_NO_AUTO_UPDATE=1`）只禁用后台自动更新，不影响 6h 节流的版本检查。

## 全局选项

```bash
--tab <tabId>        # 指定标签页 ID —— 除 open/batch/tab/session/auth(非login)/site/daemon/config/guide/star/status/trace/record 外均为必填（eval 可用 --domain 代替）
--session <name>     # 指定隔离的命名会话（也可设 BB_BROWSER_SESSION，名称匹配 [a-zA-Z0-9_-]+）
--json               # 以 JSON 格式输出（除 guide / star 外均支持；guide / star 忽略 --json 只输出纯文本）
--since <seq>        # 增量查询（network/console/errors/download wait|list/trace events）
--filter <str>       # URL 或文字过滤（CLI 在 cookies / trace events 读取；network requests 使用位置参数过滤，见 references/fetch-and-network.md）
--limit <n>          # 限制返回条数（CLI 在 trace events 读取；daemon 端 network/console/errors 也支持 limit 字段）
--jq <expr>          # 对 site 子命令的 JSON 结果应用内置 jq 过滤（支持所有 site 子命令；其他命令带 --jq 会报错）
```

## Ref 使用说明

snap 返回的 ref（快照中显示为 `[ref=<n>]`，命令行写作 `@<n>` 或 `<n>`）是元素的临时标识：

```
button [ref=0] "提交"
textbox [ref=1] "请输入姓名"
link [ref=2] "查看详情"
```

注意：
- 页面导航后 ref 失效，需重新 snap
- 动态内容加载后需重新 snap
- ref 在快照输出中以 `[ref=<n>]` 显示（0 起始），命令行接受 `@<n>` 或纯数字 `<n>`（如 `@0` 或 `0`）
- Windows PowerShell（`pwsh`）下 `@` 是 splatting/数组语法，带 `@` 的 ref 必须用单引号包裹，否则会报「缺少 ref 参数」：`bb-browser click '@5' --tab <id>`、`bb-browser fill '@3' "text" --tab <id>`；`@0` 在 PowerShell 里尤其要加引号（`'@0'`），或直接写纯数字 `0`。bash/zsh/cmd 无需加引号

详细说明：参见 [references/snapshot-refs.md](references/snapshot-refs.md)

## 并发操作

```bash
# 并发打开多个页面（各自独立 tab）
bb-browser open https://site-a.com &
bb-browser open https://site-b.com &
bb-browser open https://site-c.com &
wait
# 每个返回独立的 tabId，互不干扰；后续操作各自带上自己的 --tab
```

## 信息提取 vs 页面操作

根据目的选择不同的方法：

### 提取页面内容（用 eval）

当需要提取文章、正文等长文本时，用 `eval` 直接获取：

```bash
# 微信公众号文章
bb-browser eval "document.querySelector('#js_content').innerText" --tab <id>

# 知乎回答
bb-browser eval "document.querySelector('.RichContent-inner').innerText" --tab <id>

# 通用：获取页面主体文本
bb-browser eval "document.body.innerText.substring(0, 5000)" --tab <id>

# 获取所有链接
bb-browser eval "[...document.querySelectorAll('a')].map(a => a.href).join('\n')" --tab <id>
```

有些网站 DOM 嵌套很深，snap 输出冗长，`eval` 直接提取文本更高效。

### 操作页面元素（用 snap -i）

当需要点击、填写、选择时，用 `snap -i` 获取可交互元素：

```bash
bb-browser snap -i --tab <id>
# button [ref=0] "登录"
# textbox [ref=1] "用户名"
# textbox [ref=2] "密码"

bb-browser fill @1 "username" --tab <id>
bb-browser fill @2 "password" --tab <id>
bb-browser click @0 --tab <id>
```

`-i` 只显示可交互元素，过滤掉大量无关内容。

## MCP 集成

bb-browser 自身**不提供 MCP server**：`--mcp` 不是已识别参数（单独使用时打印帮助输出；跟在有位置参数的命令后会作为位置参数处理，例如带 `--tab` 时 `bb-browser eval --mcp --tab <id>` 会执行 `--mcp` 并报 `ReferenceError: mcp is not defined`，`bb-browser click --mcp --tab <id>` 会报 `Unknown ref: --mcp`；`eval --mcp` 不带 `--tab`/`--domain` 时先报 `Missing --tab or --domain`），
`npx -y @id-verne/bb-browser --mcp` 也不会启动任何服务。需要 MCP 形态时，用
`bb-browser` 的 HTTP daemon（默认 `127.0.0.1:19824`，凭据在 `~/.bb-browser/daemon.json`）
自己包一层 MCP server，或直接用 CLI / Hub invoke。

## 常见任务示例

### 表单填写

```bash
bb-browser open https://example.com/form      # 记下 tabId
bb-browser snap -i --tab <id>
bb-browser fill @1 "张三" --tab <id>
bb-browser fill @2 "zhangsan@example.com" --tab <id>
bb-browser click @3 --tab <id>
sleep 2
bb-browser snap -i --tab <id>                  # 确认结果
bb-browser close --tab <id>
```

### 信息提取

```bash
bb-browser open https://example.com/dashboard
bb-browser snap -i --tab <id>
bb-browser get text @5 --tab <id>
bb-browser screenshot report.png --tab <id>
bb-browser close --tab <id>
```

### 批量操作

```bash
for url in "url1" "url2" "url3"; do
  TID=$(bb-browser open "$url" | sed -n 's/^tab: //p')
  bb-browser snap -i --json --tab "$TID"
  bb-browser close --tab "$TID"
done
```

### 人机验证 / 风控插屏边界

- 复用真实浏览器和登录态**不等于**能通过 Cloudflare managed challenge / Turnstile；目标站仍可能返回验证码插屏。
- `open`/`goto`/`eval`/`snap`/`get` 检测到常见挑战页特征时会在响应 `result.warning` 附带警告，文本模式向 stderr 输出 `提示：...`；`--json` 下保留字段、不写 stderr。
- 看到该警告时，页面文本/DOM 大概率是验证码页而不是目标内容，不要当数据解析：先核查页面标题/URL，再人工完成验证、降低请求频率或改用站点官方 API。
- 只做检测提示，不识别、不绕过验证码；`open`/`goto` 返回时页面可能尚未加载完，检测是 best-effort。

<!-- 证据来源：packages/daemon/src/challenge-detection.ts:1-152 detectChallengeWarning / classifyChallengePage；packages/daemon/src/command-dispatch.ts:150-157 withChallengeWarning 及 1629,1672,1681,1703,1743,2320,2326,2339,2402 调用点；packages/cli/src/result-warning.ts:11-20 printResultWarning（仅文本模式向 stderr 打印） -->

## 深入文档

| 文档 | 说明 |
|------|------|
| [references/site-system.md](references/site-system.md) | Site 系统完整指南：平台列表、命令用法、自动 tab 管理 |
| [references/adapter-development.md](references/adapter-development.md) | Adapter 开发指南：API 逆向、三层复杂度、元数据格式 |
| [references/fetch-and-network.md](references/fetch-and-network.md) | 网络抓取与拦截：eval+fetch、network route、mock |
| [references/snapshot-refs.md](references/snapshot-refs.md) | Ref 生命周期、最佳实践、常见问题 |
