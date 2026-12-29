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
  buildNetworkRequest,
  formatBodyPreview,
  networkCommand,
  type NetworkOptions,
} from "../commands/network.js";
import { consoleCommand } from "../commands/console.js";
import { errorsCommand } from "../commands/errors.js";
import { clickCommand } from "../commands/click.js";
import { hoverCommand } from "../commands/hover.js";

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

  it("prints cursor in text mode for both empty and non-empty network lists", async () => {
    const empty = await run({ networkRequests: [], cursor: 12 });
    assert.ok(empty.logs.includes("cursor: 12"));

    const nonEmpty = await run({
      networkRequests: [{ method: "GET", url: "https://example.com", type: "Document", status: 200 }],
      cursor: 15,
    });
    assert.ok(nonEmpty.logs.includes("cursor: 15"));
  });
});

describe("console and errors cursor output", () => {
  async function captureLogs(fn: () => Promise<void>): Promise<string[]> {
    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (...parts: unknown[]) => { logs.push(parts.map(String).join(" ")); };
    try {
      await fn();
    } finally {
      console.log = originalLog;
    }
    return logs;
  }

  it("prints cursor for empty and non-empty console output", async () => {
    const emptyLogs = await captureLogs(() =>
      consoleCommand({
        send: async () => ({ result: { consoleMessages: [], cursor: 7 } } as unknown as Response),
      }),
    );
    assert.ok(emptyLogs.includes("cursor: 7"));

    const nonEmptyLogs = await captureLogs(() =>
      consoleCommand({
        send: async () => ({
          result: {
            consoleMessages: [{ type: "log", text: "hello", timestamp: 1 }],
            cursor: 9,
          },
        } as unknown as Response),
      }),
    );
    assert.ok(nonEmptyLogs.includes("cursor: 9"));
  });

  it("prints cursor for empty and non-empty errors output", async () => {
    const emptyLogs = await captureLogs(() =>
      errorsCommand({
        send: async () => ({ result: { jsErrors: [], cursor: 3 } } as unknown as Response),
      }),
    );
    assert.ok(emptyLogs.includes("cursor: 3"));

    const nonEmptyLogs = await captureLogs(() =>
      errorsCommand({
        send: async () => ({
          result: {
            jsErrors: [{ message: "Boom", timestamp: 1 }],
            cursor: 4,
          },
        } as unknown as Response),
      }),
    );
    assert.ok(nonEmptyLogs.includes("cursor: 4"));
  });
});

describe("click and hover typed role and name output", () => {
  it("prints element role and name returned by daemon", async () => {
    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (...parts: unknown[]) => { logs.push(parts.map(String).join(" ")); };
    try {
      await clickCommand("@1", {
        ensure: async () => {},
        send: async () => ({
          result: { clicked: true, role: "button", name: "Submit" },
        } as unknown as Response),
      });
      await hoverCommand("@2", {
        ensure: async () => {},
        send: async () => ({
          result: { hovered: true, role: "link", name: "Docs" },
        } as unknown as Response),
      });
    } finally {
      console.log = originalLog;
    }

    assert.equal(logs[0], '已点击: button "Submit"');
    assert.equal(logs[1], '已悬停: link "Docs"');
  });
});

describe("network requests --filter/--limit forwarding (#355)", () => {
  const parsed = (args: string[], flags: Record<string, unknown> = {}) =>
    ({ command: "network", args, flags } as never);

  it("forwards --filter and --limit to the daemon request", () => {
    const request = buildNetworkRequest(
      parsed(["requests"], { filter: "dotcom-layout-runtime", limit: 5 }),
    );
    assert.equal(request.filter, "dotcom-layout-runtime");
    assert.equal(request.limit, 5);
  });

  it("keeps the positional filter working and accepts it alongside --limit", () => {
    const request = buildNetworkRequest(parsed(["requests", "api"], { limit: 3 }));
    assert.equal(request.filter, "api");
    assert.equal(request.limit, 3);
  });

  it("rejects conflicting positional and --filter values", () => {
    assert.throws(
      () => buildNetworkRequest(parsed(["requests", "api"], { filter: "other" })),
      /Conflicting network filters/,
    );
  });

  it("rejects a non-positive or non-integer --limit", () => {
    for (const limit of [0, -1, 1.5, Number.NaN]) {
      assert.throws(
        () => buildNetworkRequest(parsed(["requests"], { limit })),
        /Invalid --limit/,
      );
    }
  });

  it("does not attach filter/limit to other subcommands", () => {
    const request = buildNetworkRequest(parsed(["routes"], { filter: "api", limit: 5 }));
    assert.equal(request.filter, undefined);
    assert.equal(request.limit, undefined);
  });
});
