/**
 * `network requests --with-body` 文本模式 body 截断提示（#195）。
 *
 * 文本模式只预览前 200 字符；超出时必须带「已截断」、完整长度和 `--json`
 * 提示，避免调用方把截断后的 body 当成完整内容解析。
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Response } from "@bb-browser/shared";
import { CliUsageError } from "../cli-errors.js";
import {
  BODY_PREVIEW_CHARS,
  buildNetworkRequest,
  formatBodyPreview,
  formatBodyErrorWarning,
  isReleasedResponseBodyError,
  networkCommand,
  parseNetworkLimit,
  type NetworkOptions,
} from "../commands/network.js";
import { consoleCommand } from "../commands/console.js";
import { errorsCommand } from "../commands/errors.js";
import { clickCommand } from "../commands/click.js";
import { hoverCommand } from "../commands/hover.js";
import { parseArgs } from "../parse-args.js";
import { buildCommandRequest } from "../request-builders.js";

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

describe("network requests --with-body bodyError warning (#358)", () => {
  const releasedError =
    "Network.getResponseBody: No resource with given identifier found";

  it("shows a prominent cause and advice for a released-resource error in zh-CN", async () => {
    const { logs } = await run({
      networkRequests: [
        {
          method: "POST",
          url: "https://example.com/submit",
          type: "Fetch",
          status: 200,
          bodyError: releasedError,
        },
      ],
    });
    const text = logs.join("\n");
    assert.match(text, /响应体获取失败/);
    assert.ok(text.includes(releasedError), "raw CDP error must be preserved");
    assert.match(text, /reload|导航/);
    assert.match(text, /导航前/);
    assert.match(text, /--with-body/);
  });

  it("does not warn when bodyError is absent and keeps normal body output", async () => {
    const { logs } = await run({
      networkRequests: [
        {
          method: "POST",
          url: "https://example.com/api",
          type: "Fetch",
          status: 200,
          responseBody: '{"ok":true}',
        },
      ],
    });
    const text = logs.join("\n");
    assert.doesNotMatch(text, /响应体获取失败/);
    assert.ok(text.includes('响应体: {"ok":true}'));
  });

  it("uses generic cause/advice for an unrelated bodyError", async () => {
    const { logs } = await run({
      networkRequests: [
        {
          method: "GET",
          url: "https://example.com/large",
          status: 200,
          bodyError: "Network.getResponseBody: Response body too large",
        },
      ],
    });
    const text = logs.join("\n");
    assert.match(text, /响应体获取失败/);
    assert.ok(text.includes("Response body too large"));
    assert.match(text, /请求完成后立即/);
  });

  it("renders the warning in English when locale=en", async () => {
    const { logs } = await run(
      {
        networkRequests: [
          {
            method: "POST",
            url: "https://example.com/submit",
            status: 200,
            bodyError: releasedError,
          },
        ],
      },
      { locale: "en" },
    );
    const text = logs.join("\n");
    assert.match(text, /Response body unavailable/);
    assert.match(text, /reload|navigation/i);
    assert.match(text, /immediately after the request completes/i);
    assert.doesNotMatch(text, /响应体获取失败/);
  });

  it("keeps the raw bodyError in --json output and prints no text warning", async () => {
    const { logs } = await run(
      { networkRequests: [{ method: "POST", url: "https://example.com", bodyError: releasedError }] },
      { json: true },
    );
    const parsed = JSON.parse(logs.join("\n")) as {
      result: { networkRequests: Array<{ bodyError?: string }> };
    };
    assert.equal(parsed.result.networkRequests[0].bodyError, releasedError);
    assert.doesNotMatch(logs.join("\n"), /响应体获取失败|Response body unavailable/);
  });

  it("classifies only the canonical released-resource message", () => {
    assert.equal(isReleasedResponseBodyError(releasedError), true);
    assert.equal(
      isReleasedResponseBodyError("No resource with given identifier found"),
      true,
    );
    assert.equal(isReleasedResponseBodyError("Network.getResponseBody: boom"), false);
  });

  it("formats a multi-line warning block with the raw error on the title", () => {
    const block = formatBodyErrorWarning(releasedError, "zh-CN");
    const lines = block.split("\n");
    assert.equal(lines.length, 3);
    assert.ok(lines[0].includes("响应体获取失败"));
    assert.ok(lines[0].includes(releasedError));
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
    ({ command: "network", args, flags }) as never;

  it("forwards --filter and --limit to the daemon request", () => {
    const request = buildNetworkRequest(
      parsed(["requests"], { filter: "dotcom-layout-runtime", limit: 5 }),
    );
    assert.equal(request.action, "requests");
    assert.equal(request.filter, "dotcom-layout-runtime");
    assert.equal(request.limit, 5);
  });

  it("keeps the positional filter and accepts --limit alongside it", () => {
    const request = buildNetworkRequest(parsed(["requests", "api"], { limit: 3 }));
    assert.equal(request.filter, "api");
    assert.equal(request.limit, 3);
  });

  it("accepts a positional filter equal to --filter", () => {
    const request = buildNetworkRequest(
      parsed(["requests", "api"], { filter: "api" }),
    );
    assert.equal(request.filter, "api");
    assert.equal(request.limit, undefined);
  });

  it("rejects conflicting positional and --filter values before dispatch", () => {
    assert.throws(
      () => buildNetworkRequest(parsed(["requests", "api"], { filter: "other" })),
      (error: unknown) =>
        error instanceof CliUsageError && /Conflicting network filters/.test(error.message),
    );
  });

  it("passes an explicit empty --filter through (daemon treats it as no filter)", () => {
    const request = buildNetworkRequest(parsed(["requests"], { filter: "" }));
    assert.equal(request.filter, "");
  });

  it("strictly parses raw limit tokens and echoes the original input", () => {
    assert.equal(parseNetworkLimit("5"), 5);
    assert.equal(parseNetworkLimit("  12 "), 12);
    for (const bad of ["0", "-1", "1.5", "5foo", "1e3", "+2", "01", "", "abc"]) {
      assert.throws(
        () => parseNetworkLimit(bad),
        (error: unknown) =>
          error instanceof CliUsageError &&
          error.message.includes("Invalid --limit") &&
          error.message.includes(JSON.stringify(bad)),
        `raw limit ${JSON.stringify(bad)} must be rejected with the token preserved`,
      );
    }
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(
        () => parseNetworkLimit(bad),
        /Invalid --limit/,
        `numeric limit ${String(bad)} must be rejected`,
      );
    }
  });

  it("rejects a non-positive-integer --limit before dispatch", () => {
    for (const limit of [0, -1, 1.5, Number.NaN]) {
      assert.throws(
        () => buildNetworkRequest(parsed(["requests"], { limit })),
        /Invalid --limit/,
        `limit=${String(limit)} must be rejected`,
      );
    }
  });

  it("does not attach filter/limit to non-requests subcommands", () => {
    const cases: Array<{ args: string[]; subCommand: string }> = [
      { args: ["routes"], subCommand: "routes" },
      { args: ["route", "example.com"], subCommand: "route" },
      { args: ["unroute", "example.com"], subCommand: "unroute" },
      { args: ["offline", "on"], subCommand: "offline" },
      { args: ["clear"], subCommand: "clear" },
    ];
    for (const { args, subCommand } of cases) {
      const request = buildNetworkRequest(parsed(args, { filter: "api", limit: 5 }));
      assert.equal(request.filter, undefined, subCommand);
      assert.equal(request.limit, undefined, subCommand);
    }
  });

  it("networkCommand forwards filter/limit options through createParsedArgs", async () => {
    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (...parts: unknown[]) => {
      logs.push(parts.map(String).join(" "));
    };
    let sent: { filter?: string; limit?: number } | undefined;
    try {
      await networkCommand("requests", undefined, {
        tabId: "3ef9",
        filter: "api",
        limit: 7,
        send: async (request) => {
          sent = request;
          return { result: { networkRequests: [] } } as unknown as Response;
        },
      });
    } finally {
      console.log = originalLog;
    }
    assert.equal(sent?.filter, "api");
    assert.equal(sent?.limit, 7);
    assert.ok(logs.join("\n").includes("没有网络请求记录"));
  });

  it("networkCommand rejects conflicting filters without sending a request", async () => {
    let sent = false;
    await assert.rejects(
      networkCommand("requests", "api", {
        tabId: "3ef9",
        filter: "other",
        send: async () => {
          sent = true;
          return { result: {} } as unknown as Response;
        },
      }),
      /Conflicting network filters/,
    );
    assert.equal(sent, false);
  });

  it("networkCommand validates the raw --limit token even when parseInt truncated it", async () => {
    let sent = false;
    await assert.rejects(
      networkCommand("requests", undefined, {
        tabId: "3ef9",
        limit: 1,
        limitRaw: "1.5",
        send: async () => {
          sent = true;
          return { result: {} } as unknown as Response;
        },
      }),
      /Invalid --limit "1\.5"/,
    );
    assert.equal(sent, false);
  });
});

describe("network requests argv parsing end-to-end (#355)", () => {
  it("parses --filter/--limit/--tab and builds the daemon request", () => {
    const parsed = parseArgs([
      "node",
      "bb-browser",
      "network",
      "requests",
      "--filter",
      "dotcom-layout-runtime",
      "--limit",
      "5",
      "--tab",
      "3ef9",
    ]);
    const request = buildCommandRequest(parsed, { defaultTabId: "3ef9" });
    assert.equal(request.filter, "dotcom-layout-runtime");
    assert.equal(request.limit, 5);
    assert.equal(request.tabId, "3ef9");
  });

  it("rejects invalid --limit tokens from real argv with the original input", () => {
    for (const bad of ["0", "-1", "1.5", "5foo", "1e3", "+2", "01", "abc", ""]) {
      const parsed = parseArgs([
        "node",
        "bb-browser",
        "network",
        "requests",
        "--limit",
        bad,
        "--tab",
        "3ef9",
      ]);
      assert.throws(
        () => buildCommandRequest(parsed, { defaultTabId: "3ef9" }),
        (error: unknown) =>
          error instanceof CliUsageError &&
          /Invalid --limit/.test(error.message) &&
          error.message.includes(JSON.stringify(bad)),
        `argv --limit ${JSON.stringify(bad)} must be rejected and echoed`,
      );
    }
  });

  it("accepts a strict positive-integer --limit from real argv", () => {
    const parsed = parseArgs([
      "node",
      "bb-browser",
      "network",
      "requests",
      "--limit",
      "42",
      "--tab",
      "3ef9",
    ]);
    const request = buildCommandRequest(parsed, { defaultTabId: "3ef9" });
    assert.equal(request.limit, 42);
  });

  it("rejects a positional filter conflicting with --filter from real argv", () => {
    const parsed = parseArgs([
      "node",
      "bb-browser",
      "network",
      "requests",
      "api",
      "--filter",
      "other",
      "--tab",
      "3ef9",
    ]);
    assert.throws(
      () => buildCommandRequest(parsed, { defaultTabId: "3ef9" }),
      /Conflicting network filters/,
    );
  });
});
