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
紧凑快照 → 分配 @ref → 直接用 ref 操作
每次交互 ~200-400 tokens
```

## snap 命令

命令名是 `snap`（不是 `snapshot`），且**必须带 `--tab <tabId>`**。

```bash
# 完整快照（显示页面结构）
bb-browser snap --tab 8c08

# 只显示可交互元素（推荐）
bb-browser snap -i --tab 8c08

# JSON 格式输出
bb-browser snap -i --json --tab 8c08
```

## 快照输出格式

```
页面: Example Site - 首页
URL: https://example.com

@1 [header]
  @2 [nav]
    @3 [a] "首页"
    @4 [a] "产品"
    @5 [a] "关于"
  @6 [button] "登录"

@7 [main]
  @8 [h1] "欢迎"
  @9 [form]
    @10 [input type="email"] placeholder="邮箱"
    @11 [input type="password"] placeholder="密码"
    @12 [button type="submit"] "登录"

@13 [footer]
  @14 [a] "隐私政策"
```

## 使用 Ref

有了 ref 后直接操作（同样要带 `--tab`）：

```bash
# 点击登录按钮
bb-browser click @6 --tab 8c08

# 填写邮箱
bb-browser fill @10 "user@example.com" --tab 8c08

# 填写密码
bb-browser fill @11 "password123" --tab 8c08

# 提交表单
bb-browser click @12 --tab 8c08
```

> Windows PowerShell（`pwsh`）下 `@` 会被解析为 splatting/数组语法，`@ref` 必须用单引号包裹：`bb-browser click '@6' --tab 8c08`、`bb-browser fill '@10' "user@example.com" --tab 8c08`；bash/zsh 与 cmd 可直接写 `@6`。

## 用 Ref 下载图片

`<img>` 元素拿到 ref 后可直接下载原图（读取 `currentSrc` / `src`）：

```bash
bb-browser download <img-ref> ./photo.png --tab 8c08
```

输出路径由你指定；单图上限 10MB，Hub 远程调用默认拒绝。

## Ref 生命周期

**重要**：页面变化后 ref 会失效！

```bash
# 获取初始快照
bb-browser snap -i --tab 8c08
# @1 [button] "下一页"

# 点击触发页面变化
bb-browser click @1 --tab 8c08

# 必须重新获取快照！
bb-browser snap -i --tab 8c08
# @1 [h1] "第二页"  ← 现在是不同的元素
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
bb-browser click @1 --tab 8c08          # 再使用

# 错误
bb-browser open https://example.com
bb-browser click @1 --tab 8c08          # ref 不存在！
```

### 2. 导航后重新 Snap

```bash
bb-browser click @5 --tab 8c08          # 导航到新页面
bb-browser snap -i --tab 8c08           # 获取新页面的 ref
bb-browser click @1 --tab 8c08          # 使用新的 ref
```

### 3. 动态变化后重新 Snap

```bash
bb-browser click @1 --tab 8c08          # 打开下拉菜单
bb-browser snap -i --tab 8c08           # 获取菜单项的 ref
bb-browser click @7 --tab 8c08          # 选择菜单项
```

### 4. 等待加载完成

CLI 没有 `wait` 命令，用 `sleep` 或直接轮询快照：

```bash
bb-browser click @3 --tab 8c08          # 触发 AJAX 加载
sleep 1 && bb-browser snap -i --tab 8c08   # 再看新内容的 ref
```

## Ref 格式说明

```
@1 [tag type="value"] "文本内容" placeholder="提示"
│   │   │             │          │
│   │   │             │          └─ 其他属性
│   │   │             └─ 可见文本
│   │   └─ 关键属性
│   └─ HTML 标签
└─ 唯一 ref ID
```

### 常见模式

```
@1 [button] "提交"                    # 按钮
@2 [input type="email"]               # 邮箱输入框
@3 [input type="password"]            # 密码输入框
@4 [a href="/page"] "链接文字"         # 链接
@5 [select]                           # 下拉框
@6 [textarea] placeholder="请输入"     # 文本域
@7 [checkbox] checked                 # 已勾选的复选框
@8 [radio] selected                   # 已选中的单选框
```

## 常见问题

### "Ref not found" 错误

页面已变化，ref 失效了：

```bash
# 重新获取快照
bb-browser snap -i --tab 8c08
```

### 元素不在快照中

可能需要滚动或等待：

```bash
# 滚动到底部
bb-browser scroll down --tab 8c08
bb-browser snap -i --tab 8c08

# 或等待动态内容
sleep 2 && bb-browser snap -i --tab 8c08
```

### 快照太长

使用 `-i` 只显示可交互元素：

```bash
# 完整快照可能很长
bb-browser snap --tab 8c08

# 只显示可交互元素（推荐）
bb-browser snap -i --tab 8c08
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
bb-browser get text @5 --tab 8c08
```
