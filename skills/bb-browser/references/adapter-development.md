# Adapter 开发指南

## 开发流程概览

1. 用 `network` 命令逆向 API
2. 用 `eval` 测试 fetch 是否可行
3. 编写 adapter JS 文件
4. 保存到 `~/.bb-browser/sites/` 测试
5. 提交 PR 到社区仓库

<!-- 证据来源：packages/cli/src/index.ts:725-746 guide 命令输出 -->

## Step 1：逆向 API

```bash
# 清空旧记录
bb-browser network clear --tab <tabId>

# 刷新页面触发请求
bb-browser reload --tab <tabId>

# 查看 API 请求（filter 是位置参数，不是 --filter）
bb-browser network requests "api" --with-body --json --tab <tabId>
```

重点关注：
- 请求 URL 和参数格式
- 认证方式（Cookie / Bearer token / CSRF token）
- 响应数据结构

## Step 2：测试 fetch

```bash
# 直接在浏览器中测试 fetch（Tier 1 验证）
bb-browser eval "fetch('/api/endpoint',{credentials:'include'}).then(r=>r.json())" --tab <tabId>
```

根据结果判断复杂度：
- **能直接拿到数据** → Tier 1（Cookie 认证，如 Reddit/GitHub/V2EX）
- **需要额外请求头** → Tier 2（如 Twitter：Bearer + CSRF token）
- **需要请求签名或注入** → Tier 3（如小红书：Pinia store / Webpack 模块）

## Step 3：编写 Adapter

### 元数据格式（`/* @meta */` 块）

<!-- 证据来源：packages/cli/src/commands/site.ts:115-178 parseSiteMeta()；packages/daemon/src/site-adapter.ts:192-254 同构实现 -->

```javascript
/* @meta
{
  "name": "platform/command",
  "description": "功能描述",
  "domain": "www.example.com",
  "args": {
    "query": {"required": true, "description": "搜索关键词"},
    "count": {"required": false, "description": "返回数量"}
  },
  "capabilities": ["search"],
  "readOnly": true,
  "example": "bb-browser site platform/command value"
}
*/
async function(args) {
  // adapter 实现
}
```

### 元数据字段说明

| 字段 | 必需 | 说明 |
|------|------|------|
| `name` | 否 | 唯一标识，格式 `platform/command`；省略时由相对文件路径推导（如 `platform/command`） |
| `description` | 否 | 功能描述（缺省为空串） |
| `domain` | 否 | 目标网站域名（用于自动 tab 匹配与新建 tab；缺省为空串），建议填写 |
| `startPath` | 否 | 打开新 tab 时使用的同源起始路径（如 `/search`、`/v0/topstories.json`）；根路径会跳转到其他域名或登录页时使用，跨源或非法值会被忽略（回退为 `https://<domain>/`）。见 `packages/daemon/src/site-adapter.ts:112-124` `buildSiteStartUrl()` |
| `args` | 否 | 参数定义（对象，每个键含 `required` 和 `description`）；缺省为 `{}`，旧 `// @tag` 模式下 `@args a,b` 会解析为全部 `required: true` |
| `capabilities` | 否 | 能力标签数组（解析并保存在元信息中） |
| `readOnly` | 否 | 是否只读操作；`true` 时若执行期间因页面导航导致上下文丢失，运行器最多重试 2 次（非只读 adapter 不重试，避免重复写入） |
| `example` | 否 | 使用示例 |

### 旧格式兼容

也支持 `// @tag value` 注释格式（向后兼容）：

```javascript
// @name platform/command
// @description 功能描述
// @domain www.example.com
// @args query,filter
// @example bb-browser site platform/command value
```

<!-- 证据来源：packages/cli/src/commands/site.ts:150-178 旧格式解析；packages/daemon/src/site-adapter.ts:226-254 -->

## 三层复杂度示例

### Tier 1：Cookie 认证（~1 分钟）

直接 fetch，`credentials: 'include'` 自动带 Cookie。

```javascript
/* @meta
{
  "name": "reddit/search",
  "description": "Search Reddit posts",
  "domain": "www.reddit.com",
  "args": {"query": {"required": true, "description": "Search query"}},
  "readOnly": true,
  "example": "bb-browser site reddit/search 'local LLM'"
}
*/
async function(args) {
  if (!args.query) return {error: 'Missing argument: query'};
  const resp = await fetch(
    '/search.json?q=' + encodeURIComponent(args.query) + '&limit=10',
    {credentials: 'include'}
  );
  if (!resp.ok) return {error: 'HTTP ' + resp.status, hint: 'Not logged in?'};
  const data = await resp.json();
  return data.data.children.map(c => ({
    title: c.data.title,
    url: 'https://www.reddit.com' + c.data.permalink,
    score: c.data.score,
    subreddit: c.data.subreddit
  }));
}
```

### Tier 2：Bearer + CSRF token（~3 分钟）

需要从页面提取 token 构造请求头。

```javascript
/* @meta
{
  "name": "twitter/search",
  "description": "Search tweets",
  "domain": "twitter.com",
  "args": {"query": {"required": true, "description": "Search query"}},
  "readOnly": true
}
*/
async function(args) {
  // 从 cookie 提取 CSRF token
  const csrf = document.cookie.match(/ct0=([^;]+)/)?.[1];
  if (!csrf) return {error: 'CSRF token not found', hint: 'Not logged in?'};

  // 构造带认证的请求
  const resp = await fetch('/i/api/2/search/adaptive.json?q=' + encodeURIComponent(args.query), {
    credentials: 'include',
    headers: {
      'authorization': 'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs...',
      'x-csrf-token': csrf
    }
  });
  if (!resp.ok) return {error: 'HTTP ' + resp.status};
  return await resp.json();
}
```

### Tier 3：Webpack 注入 / Pinia store（~10 分钟）

需要访问页面内部状态或调用内部模块。

## 抗变更模式

网站频繁更新前端代码（CSS class、webpack module ID、GraphQL queryId 等）。以下是经过验证的抗变更模式。

### 模式 1：结构化 DOM 提取（替代 CSS class 选择器）

**问题**：网站经常修改 CSS class 名（如 Google 从 `div.g` 改为 `div.MjjYud`），导致 adapter 失效。

**方案**：用语义化 HTML 元素（h3、a、article）定位内容，不依赖任何 class name。

```javascript
// ❌ 脆弱：依赖 CSS class（Google 已多次更改）
const items = doc.querySelectorAll('div.g');

// ✅ 稳健：用语义元素定位
const h3s = doc.querySelectorAll('h3');
for (const h3 of h3s) {
  const a = h3.closest('a');
  if (!a) continue;
  const link = a.getAttribute('href');
  if (!link || !link.startsWith('http')) continue;
  const title = h3.textContent.trim();

  // 向上查找结果容器（找到有多个 h3 兄弟的层级停止）
  let container = a;
  while (container.parentElement && container.parentElement.tagName !== 'BODY') {
    const sibs = [...container.parentElement.children];
    if (sibs.filter(s => s.querySelector('h3')).length > 1) break;
    container = container.parentElement;
  }

  // 在容器内、链接外查找摘要
  const linkBlock = a.closest('div') || a;
  let snippet = '';
  for (const sp of container.querySelectorAll('span')) {
    if (linkBlock.contains(sp)) continue;
    const t = sp.textContent.trim();
    if (t.length > 30 && t !== title) { snippet = t; break; }
  }
  results.push({ title, url: link, snippet });
}
```

**适用于**：Google、Bing、DuckDuckGo、HackerNews 等搜索/列表页面。

### 模式 2：Webpack 模块动态发现（替代硬编码 module ID）

**问题**：SPA 网站（如 Twitter/X）的 webpack module ID 在每次部署时都会变化，硬编码 ID 很快失效。

**方案**：通过搜索模块源码中的稳定签名来动态查找模块。

```javascript
// 第一步：获取 webpack require 函数
let __webpack_require__;
const chunkId = '__bb_' + Date.now();
window.webpackChunk_twitter_responsive_web.push(
  [[chunkId], {}, (req) => { __webpack_require__ = req; }]
);

// 第二步：按源码签名查找模块（不依赖 module ID）
// 示例：查找 Transaction ID 生成器
let genTxId;
for (const id of Object.keys(__webpack_require__.m)) {
  const src = __webpack_require__.m[id].toString();
  // 用模块源码中稳定的字符串特征来匹配
  if (src.includes('jf.x.com') && src.includes('jJ:')) {
    genTxId = __webpack_require__(id).jJ;
    break;
  }
}
if (!genTxId) return {
  error: 'Cannot find transaction ID generator',
  hint: 'Twitter webpack structure may have changed.'
};

// 第三步：按 operationName 查找 GraphQL queryId
let queryId;
for (const id of Object.keys(__webpack_require__.m)) {
  const src = __webpack_require__.m[id].toString();
  const m = src.match(/queryId:"([^"]+)",operationName:"CreateTweet"/);
  if (m) { queryId = m[1]; break; }
}
if (!queryId) return {
  error: 'Cannot find CreateTweet queryId',
  hint: 'Twitter GraphQL schema may have changed.'
};
```

**选择签名的原则**：
- 选择**业务语义**字符串而非技术细节（`jf.x.com` 比变量名稳定）
- 选择**多个特征**组合匹配（`includes('A') && includes('B')`）
- 选择**export 名**匹配（`jJ:` 是 minified 的 export key，比函数体稳定）
- 对于 GraphQL：`operationName` 几乎不变，`queryId` 会变 → 用前者查后者

**适用于**：Twitter/X、小红书、抖音等 SPA 应用。

### 模式 3：Vue/React 内部状态访问

```javascript
// Vue 3 + Pinia（如小红号）
const app = document.querySelector('#app').__vue_app__;
const store = app.config.globalProperties.$pinia._s.get('user');

// React（如 Reddit new）
const fiber = document.querySelector('#App')._reactRootContainer?._internalRoot?.current;
```

**注意**：内部状态访问比 API 调用更脆弱，优先使用 API 逆向。

## Step 4：测试

```bash
# 保存到私有目录（优先级高于社区库）
# 文件路径：~/.bb-browser/sites/platform/command.js

# 可选：查看 adapter 元信息（直接读取本地文件，无需启动 daemon；支持 --json / --jq）
bb-browser site info platform/command

# 测试运行
bb-browser site platform/command "test query" --json

# 可选：保留原始 __pinix_site_result carrier 元数据（默认自动解包 data）
bb-browser site platform/command "test query" --raw-envelope --json

# 验证输出格式（文本模式会 pretty-print adapter 返回的 JSON）
bb-browser site platform/command "test query"

# 可选：用内置 --jq 在结果上过滤（支持所有 site 子命令，含 select / contains / length / keys / 切片）
bb-browser site platform/command "test query" --jq '.items[] | {title}'
```

说明：
- 匹配多个同名 adapter 时私有目录 `~/.bb-browser/sites/` 优先于社区目录 `~/.bb-browser/bb-sites/`。
- `site list` / `site search` / `site info` 直接扫描本地文件，不依赖 daemon 或浏览器。
- 同目录下的 `_helper.js` 会被自动前置注入到同目录 adapter 的执行上下文中（daemon 路径）。
- 运行 site 命令时会尝试在后台静默更新社区库（`startSilentUpdate`）。

## Step 5：贡献社区

```bash
# 方式 A：使用 gh CLI
git clone https://github.com/ID-VerNe/bb-sites && cd bb-sites
git checkout -b feat-platform
# 添加 adapter 文件
git push -u origin feat-platform
gh pr create --repo ID-VerNe/bb-sites

# 方式 B：使用 bb-browser 自身
bb-browser site github/fork ID-VerNe/bb-sites
git clone https://github.com/YOUR_USER/bb-sites && cd bb-sites
git checkout -b feat-platform
# 添加 adapter 文件
git push -u origin feat-platform
bb-browser site github/pr-create ID-VerNe/bb-sites --title "feat(platform): add adapters" --head "YOUR_USER:feat-platform"
```

## 错误处理规范

adapter 返回错误时，使用统一格式：

```javascript
// 参数缺失
return {error: 'Missing argument: query'};

// HTTP 错误 + 登录提示
return {error: 'HTTP 401', hint: 'Not logged in?'};

// 自定义错误
return {error: 'Rate limited', hint: 'Try again in 60 seconds'};
```

系统仅在 adapter 未提供 `hint` 时，才会用正则 `/401|403|unauthorized|forbidden|not.?logged|login.?required|sign.?in|auth/i` 自动检测 `error` 是否属于登录错误并生成登录提示；adapter 自己返回的 `hint` 优先级更高，不会被覆盖。

<!-- 证据来源：packages/cli/src/site-errors.ts:22-46 AUTH_ERROR_RE 与 resolveSiteErrorHint()；packages/cli/src/commands/site.ts:1085-1101 错误输出 -->

## 报告 Adapter Bug

```bash
# 通过 gh CLI
gh issue create --repo ID-VerNe/bb-sites --title "[adapter-name] 描述"

# 通过 bb-browser
bb-browser site github/issue-create ID-VerNe/bb-sites --title "[adapter-name] 描述"
```
