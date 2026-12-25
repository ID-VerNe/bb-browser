/**
 * `network requests --with-body` 文本模式 body 截断提示（#195）。
 *
 * 文本模式只预览前 200 字符；超出时必须带「已截断」、完整长度和 `--json`
 * 提示，避免调用方把截断后的 body 当成完整内容解析。
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Response } from "@bb-browser/shared";
import {
  BODY_PREVIEW_CHARS,
  formatBodyPreview,
  networkCommand,
  type NetworkOptions,
} from "../commands/network.js";

async function run(
  result: Record<string, unknown>,
  options: NetworkOptions = {},
): Promise<{ logs: string[]; errors: string[] }> {
  const logs: string[] = [];
  const errors: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...parts: unknown[]) => { logs.push(parts.map(String).join(" ")); };
  console.error = (...parts: unknown[]) => { errors.push(parts.map(String).join(" ")); };
  try {
    await networkCommand("requests", undefined, {
      tabId: "3ef9",
      withBody: true,
      ...options,
      send: async () => ({ result } as unknown as Response),
    });
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
  return { logs, errors };
}

const longBody = `{"data":"${"A".repeat(1500)}","marker":"END_OF_BODY"}`;

describe("formatBodyPreview", () => {
  it("returns short bodies unchanged", () => {
    assert.equal(formatBodyPreview("small"), "small");
    assert.equal(formatBodyPreview("x".repeat(BODY_PREVIEW_CHARS)), "x".repeat(BODY_PREVIEW_CHARS));
  });

  it("marks truncated bodies with length and --json hint", () => {
    const preview = formatBodyPreview(longBody);
    assert.equal(preview.startsWith(longBody.slice(0, BODY_PREVIEW_CHARS)), true);
    assert.match(preview, /已截断/);
    assert.ok(preview.includes(`共 ${longBody.length} 字符`));
    assert.ok(preview.includes("--json"));
    assert.equal(preview.includes("END_OF_BODY"), false);
  });
});

describe("network requests --with-body text output", () => {
  it("shows full short request and response bodies without truncation notice", async () => {
    const { logs } = await run({
      networkRequests: [{
        method: "POST",
        url: "https://example.com/api",
        type: "Fetch",
        status: 200,
        statusText: "OK",
        requestBody: '{"q":"short"}',
        responseBody: '{"ok":true}',
      }],
    });
    const text = logs.join("\n");
    assert.ok(text.includes('请求体: {"q":"short"}'));
    assert.ok(text.includes('响应体: {"ok":true}'));
    assert.equal(text.includes("已截断"), false);
  });

  it("flags truncated request and response bodies in text mode", async () => {
    const { logs } = await run({
      networkRequests: [{
        method: "POST",
        url: "https://example.com/probe",
        type: "Fetch",
        status: 200,
        statusText: "OK",
        requestBody: longBody,
        responseBody: longBody,
      }],
    });
    const text = logs.join("\n");
    for (const label of ["请求体", "响应体"]) {
      const line = logs.find((l) => l.trim().startsWith(`${label}:`));
      assert.ok(line, `missing ${label} line`);
      assert.match(line, /已截断/);
      assert.ok(line.includes(`共 ${longBody.length} 字符`));
      assert.ok(line.includes("--json"));
      assert.equal(line.includes("END_OF_BODY"), false);
    }
    assert.equal((text.match(/已截断/g) ?? []).length, 2);
  });

  it("keeps full bodies in --json output", async () => {
    const { logs } = await run({
      networkRequests: [{
        method: "POST",
        url: "https://example.com/probe",
        requestBody: longBody,
        responseBody: longBody,
      }],
    }, { json: true });
    const parsed = JSON.parse(logs.join("\n")) as {
      result: { networkRequests: Array<{ requestBody: string; responseBody: string }> };
    };
    assert.equal(parsed.result.networkRequests[0].requestBody, longBody);
    assert.equal(parsed.result.networkRequests[0].responseBody, longBody);
    assert.equal(logs.join("\n").includes("已截断"), false);
  });
});

describe("network requests --filter and --limit forwarding", () => {
  it("forwards options.filter and options.limit in the daemon request payload", async () => {
    let captured: Record<string, unknown> | undefined;
    const originalLog = console.log;
    console.log = () => {};
    try {
      await networkCommand("requests", undefined, {
        tabId: "t1",
        filter: "api",
        limit: 5,
        json: true,
        send: async (req) => {
          captured = req as unknown as Record<string, unknown>;
          return { result: { networkRequests: [] } } as unknown as Response;
        },
      });
    } finally {
      console.log = originalLog;
    }
    assert.equal(captured?.method, "network");
    assert.equal(captured?.action, "requests");
    assert.equal(captured?.filter, "api");
    assert.equal(captured?.limit, 5);
    assert.equal(captured?.tabId, "t1");
  });

  it("still supports positional [filter] and prefers explicit --filter when both are given", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const originalLog = console.log;
    console.log = () => {};
    try {
      await networkCommand("requests", "pos-filter", {
        tabId: "t1",
        json: true,
        send: async (req) => {
          captured.push(req as unknown as Record<string, unknown>);
          return { result: { networkRequests: [] } } as unknown as Response;
        },
      });
      await networkCommand("requests", "pos-filter", {
        tabId: "t1",
        filter: "flag-filter",
        limit: 10,
        json: true,
        send: async (req) => {
          captured.push(req as unknown as Record<string, unknown>);
          return { result: { networkRequests: [] } } as unknown as Response;
        },
      });
    } finally {
      console.log = originalLog;
    }
    assert.equal(captured[0].filter, "pos-filter");
    assert.equal(captured[0].limit, undefined);
    assert.equal(captured[1].filter, "flag-filter");
    assert.equal(captured[1].limit, 10);
  });
});
