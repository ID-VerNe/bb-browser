import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanSites } from "@bb-browser/shared";

describe("CLI scanSites", () => {
  it("excludes _helper.js files while indexing runnable adapters", async () => {
    const root = mkdtempSync(join(tmpdir(), "bb-cli-scan-sites-"));
    try {
      const siteDir = join(root, "xueqiu");
      mkdirSync(siteDir, { recursive: true });
      writeFileSync(
        join(siteDir, "_helper.js"),
        "// Shared Xueqiu helpers\nfunction xueqiuJson() { return {}; }\n",
        "utf-8",
      );
      writeFileSync(
        join(siteDir, "hot.js"),
        `/* @meta\n{"name":"xueqiu/hot","description":"Hot posts","domain":"xueqiu.com","args":{},"readOnly":true,"example":"bb-browser site xueqiu/hot"}\n*/\nasync function() { return {}; }\n`,
        "utf-8",
      );

      const sites = await scanSites(root, "community");
      assert.deepEqual(
        sites.map((s) => s.name),
        ["xueqiu/hot"],
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
