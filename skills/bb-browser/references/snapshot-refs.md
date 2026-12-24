# Snapshot + Refs 工作流

bb-browser 使用紧凑的元素引用（ref），大幅减少 AI Agent 的上下文消耗。

## 工作原理

### 传统方式的问题

```
完整 DOM/HTML 发送给 AI → AI 解析 → 生成 CSS 选择器 → 执行操作
每次交互 ~3000-5000 tokens
```

### bb-browser 的方案

```
紧凑快照 → 分配 ref（输出形如 [ref=0]）→ 直接用 @0 / 0 操作
每次交互 ~200-400 tokens
```

## snap 命令

主命令名是 `snap`，`snapshot` 是兼容别名（`packages/cli/src/command-alias.ts` 会把 `snapshot` 归一化为 `snap`），且**必须带 `--tab <tabId>`**。

```bash
# 完整快照（显示页面结构）
bb-browser snap --tab 8c08

# 只显示可交互元素（推荐）
bb-browser snap -i --tab 8c08

# 紧凑输出（省略 <tag> 后缀并缩短文本截断长度）
bb-browser snap -c --tab 8c08

# 限制树深度 / 限定 CSS 选择器范围
bb-browser snap -d 3 --tab 8c08
bb-browser snap -s "form" --tab 8c08

# JSON 格式输出
bb-browser snap -i --json --tab 8c08
```

## 快照输出格式

CLI 实际输出由标题、URL 和快照正文组成（`packages/cli/src/commands/snapshot.ts:48-53`）：

```bash
$ bb-browser snap -i --tab 8c08
标题: Example Domain
URL: https://example.com/

button [ref=0] "提交"
link [ref=1] "查看详情"
textbox [ref=2] "请输入姓名"
```

完整模式（不带 `-i`）带缩进与标签名：

```bash
$ bb-browser snap --tab 8c08
标题: Example Domain
URL: https://example.com/

- body "提交 查看详情" <body>
  - button [ref=0] "提交" <button>
    - text "提交"
  - link [ref=1] "查看详情" <a>
    - text "查看详情"
  - textbox [ref=2] "请输入姓名" <input>
```

说明（`packages/daemon/src/command-dispatch.ts` 的 `convertBuildDomTreeResult`）：
- ref 编号从 `0` 开始，在输出里以 `[ref=<n>]` 显示。
- `-i` 只输出带 ref 的可交互节点，每行格式为 `role [ref=<n>] "<name>"`。
- 完整模式每行格式为 `- role [ref=<n>] "<name>" <tag>`；加 `-c` 时省略 `<tag>`，并把文本截断长度缩短（名称 80→50、文本 120→80）。
- `<name>` 优先取 `aria-label`、`title`；对 `input`/`textarea`，**已填的当前值**（live `el.value`，回退 `value` 属性）优先于 `placeholder`，只有空值才显示 `placeholder`；之后是 `alt`、子文本、`name`，超长会以 `...` 截断。
- 密码/密钥类字段不回显原文：`input[type=password]`、`name/id/aria-label/placeholder/autocomplete` 命中 `password/secret/token/pat/api key/密码/密钥/令牌` 等关键词、或带 `data-1p-ignore` 的输入框，已填时值只显示 `••••••••（N chars）`（N 为字符数）；若同时有 `aria-label`/`title`，保留标签并在其后附加该打码长度，空值仍显示 placeholder。普通文本框显示真实值。
- `--json` 返回 `{ "result": { "title", "url", "snapshotData": { "snapshot", "refs" }, "tab" } }`，其中 `refs` 以 ref 编号为键，`refs[].name` 与快照文本使用同一套取值/打码规则。

## 使用 Ref

有了 ref 后直接操作（同样要带 `--tab`）。ref 既可写成 `@<n>` 也可写成纯数字 `<n>`（CLI 会去掉前导 `@`）：

```bash
# 点击登录按钮
bb-browser click @6 --tab 8c08
bb-browser click 6 --tab 8c08            # 等价写法

# 填写邮箱
bb-browser fill @0 "user@example.com" --tab 8c08

# 填写密码
bb-browser fill @1 "password123" --tab 8c08

# 提交表单
bb-browser click @2 --tab 8c08
```

> Windows PowerShell（`pwsh`）下 `@` 会被解析为 splatting/数组语法，`@ref` 必须用单引号包裹：`bb-browser click '@6' --tab 8c08`、`bb-browser fill '@10' "user@example.com" --tab 8c08`；bash/zsh 与 cmd 可直接写 `@6`。PowerShell 里 `@0` 同样需要引号（`'@0'`），或直接写纯数字 `0`。

## 用 Ref 下载图片

`<img>` 元素拿到 ref 后可直接下载原图（读取 `currentSrc` / `src`，见 `packages/daemon/src/command-dispatch.ts:301-326` `resolveImageRef`）：

```bash
bb-browser download <img-ref> ./photo.png --tab 8c08
```

输出路径由你指定；单图上限 10MB（`MAX_IMAGE_BYTES = 10 * 1024 * 1024`），Hub 远程调用默认拒绝。普通静态 `<img>` 在快照里通常没有 ref，此时直接用图片 URL 下载：`bb-browser download <url> ./photo.png --tab <id>`。

## Ref 生命周期

**重要**：页面变化后 ref 会失效！

```bash
# 获取初始快照
bb-browser snap -i --tab 8c08
# button [ref=0] "下一页"

# 点击触发页面变化
bb-browser click 0 --tab 8c08

# 必须重新获取快照！
bb-browser snap -i --tab 8c08
# heading [ref=0] "第二页"  ← 现在是不同的元素
```

### Ref 失效的场景

1. **页面导航**：点击链接、表单提交后跳转
2. **动态加载**：AJAX 加载新内容
3. **DOM 变化**：JavaScript 修改页面结构
4. **弹窗/下拉**：打开模态框、展开菜单

## 最佳实践

### 1. 操作前先 Snap

```bash
# 正确
bb-browser open https://example.com     # → tabId: 8c08
bb-browser snap -i --tab 8c08           # 先获取 ref
bb-browser click 0 --tab 8c08           # 再使用

# 错误
bb-browser open https://example.com
bb-browser click 0 --tab 8c08           # ref 不存在！
```

### 2. 导航后重新 Snap

```bash
bb-browser click 5 --tab 8c08           # 导航到新页面
bb-browser snap -i --tab 8c08           # 获取新页面的 ref
bb-browser click 0 --tab 8c08           # 使用新的 ref
```

### 3. 动态变化后重新 Snap

```bash
bb-browser click 0 --tab 8c08           # 打开下拉菜单
bb-browser snap -i --tab 8c08           # 获取菜单项的 ref
bb-browser click 6 --tab 8c08           # 选择菜单项
```

### 4. 等待加载完成

CLI 没有 `wait` 命令，用 `sleep` 或直接轮询快照：

```bash
bb-browser click 2 --tab 8c08           # 触发 AJAX 加载
sleep 1 && bb-browser snap -i --tab 8c08   # 再看新内容的 ref
```

## Ref 格式说明

```
- button [ref=0] "提交" <button>
│  │      │       │      └─ HTML 标签（-c 或 -i 模式下不显示）
│  │      │       └─ 元素名称（aria-label/title/已填值或 placeholder/alt/文本；敏感值打码）
│  │      └─ 从 0 开始的唯一 ref 编号（命令行使用 @0 或 0）
│  └─ 可访问性 role
└─ 树层级缩进（仅完整模式）
```

### 常见模式

```
button [ref=0] "提交"
textbox [ref=1] "邮箱"
textbox [ref=2] "密码"
link [ref=3] "查看详情"
combobox [ref=4] "选项 A 选项 B"
checkbox [ref=5]
radio [ref=6] "选项"
textarea [ref=7] "请输入"
```

> 快照输出不附带 `checked` / `selected` 状态标注；需要查询勾选状态时用 `eval`（例如 `bb-browser eval "document.querySelector('#agree').checked" --tab 8c08`）。

## 常见问题

### "Unknown ref" 错误

页面已变化，ref 失效了（daemon 报错形如 `Unknown ref: 999. Run snapshot first.`）：

```bash
# 重新获取快照
bb-browser snap -i --tab 8c08
```

### 元素不在快照中

可能需要滚动或等待，或者该元素本身不可交互（例如纯 `<img>`）：

```bash
# 滚动到底部
bb-browser scroll down --tab 8c08
bb-browser snap -i --tab 8c08

# 或等待动态内容
sleep 2 && bb-browser snap -i --tab 8c08
```

### 快照太长

使用 `-i` 只显示可交互元素，或用 `-c` / `-d` / `-s` 进一步压缩：

```bash
# 完整快照可能很长
bb-browser snap --tab 8c08

# 只显示可交互元素（推荐）
bb-browser snap -i --tab 8c08

# 限定到某个容器 / 限制深度
bb-browser snap -s "form" -d 3 --tab 8c08

# 选择器没匹配到元素会直接报错，不会回退成整页
bb-browser snap -s ".result-list" --tab 8c08
```

### 需要操作不可交互元素

使用 `eval` 直接执行 JavaScript：

```bash
bb-browser eval "document.querySelector('.hidden-element').click()" --tab 8c08
```

## 调试技巧

```bash
# 查看完整页面结构
bb-browser snap --tab 8c08

# 只看可交互元素
bb-browser snap -i --tab 8c08

# JSON 格式便于解析
bb-browser snap -i --json --tab 8c08

# 获取特定元素的文本
bb-browser get text 5 --tab 8c08
```
