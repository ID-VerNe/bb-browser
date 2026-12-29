/**
 * Long-form `bb-browser guide` output.
 *
 * The historical guide was English-only; #361 adds a zh-CN translation.
 * Command lines, URLs, and file paths are identical in both locales.
 */

import type { Locale } from "./i18n.js";

const GUIDE_EN = `How to turn any website into a bb-browser site adapter
=======================================================

1. REVERSE ENGINEER the API
   bb-browser network clear --tab <tabId>
   bb-browser reload --tab <tabId>
   bb-browser network requests --filter "api" --with-body --json --tab <tabId>

2. TEST if direct fetch works (Tier 1)
   bb-browser eval "fetch('/api/endpoint',{credentials:'include'}).then(r=>r.json())" --tab <tabId>

3. WRITE the adapter (one JS file per operation)

4. TEST it
   Save to ~/.bb-browser/sites/platform/command.js (private, takes priority)
   bb-browser site platform/command "test query" --json

5. CONTRIBUTE
   Full guide: https://github.com/ID-VerNe/bb-sites/blob/main/SKILL.md`;

const GUIDE_ZH_CN = `如何把任意网站做成 bb-browser site adapter
=======================================================

1. 逆向 API
   bb-browser network clear --tab <tabId>
   bb-browser reload --tab <tabId>
   bb-browser network requests --filter "api" --with-body --json --tab <tabId>

2. 验证直接 fetch 是否可行（Tier 1）
   bb-browser eval "fetch('/api/endpoint',{credentials:'include'}).then(r=>r.json())" --tab <tabId>

3. 编写 adapter（每个操作一个 JS 文件）

4. 测试
   保存到 ~/.bb-browser/sites/platform/command.js（私有目录，优先级最高）
   bb-browser site platform/command "test query" --json

5. 贡献
   完整指南：https://github.com/ID-VerNe/bb-sites/blob/main/SKILL.md`;

export function getGuideText(locale: Locale): string {
  return locale === "zh-CN" ? GUIDE_ZH_CN : GUIDE_EN;
}
