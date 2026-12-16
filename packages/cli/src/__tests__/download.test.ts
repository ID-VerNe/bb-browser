/**
 * Unit tests for CLI download command validation (#107).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { downloadCommand } from "../commands/download.js";

describe("CLI downloadCommand validation", () => {
  it("throws when source is missing", async () => {
    await assert.rejects(
      async () => downloadCommand("", "out.png"),
      { message: "缺少图片 URL 或元素 ref" },
    );
  });

  it("throws when output path is missing", async () => {
    await assert.rejects(
      async () => downloadCommand("https://example.com/a.png", ""),
      { message: "缺少输出路径" },
    );
  });
});
