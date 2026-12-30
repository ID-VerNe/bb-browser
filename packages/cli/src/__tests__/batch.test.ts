import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  COMMANDS,
  type BatchRequest,
  type BatchResponse,
  type Request,
  type Response,
} from "@bb-browser/shared";
import { CliUsageError } from "../cli-errors.js";
import {
  DISALLOWED_BATCH_COMMANDS,
  batchCommand,
  formatBatchSummary,
  parseBatchInput,
  splitCommandLine,
  tokensToBatchRequest,
} from "../commands/batch.js";
import { authCommand } from "../commands/auth.js";
import { downloadCommand } from "../commands/download.js";
import { frameListCommand } from "../commands/frame.js";
import { networkCommand } from "../commands/network.js";
import { openCommand } from "../commands/open.js";
import { recordCommand } from "../commands/record.js";
import { sessionCommand } from "../commands/session.js";
import { tabCommand } from "../commands/tab.js";
import { traceCommand } from "../commands/trace.js";
import { parseArgs } from "../parse-args.js";
import { COMMAND_REQUEST_BUILDERS, buildCommandRequest } from "../request-builders.js";

describe("splitCommandLine", () => {
  it("splits quoted and escaped tokens cleanly", () => {
    assert.deepEqual(
      splitCommandLine(`network route "*analytics*" --abort`),
      ["network", "route", "*analytics*", "--abort"],
    );
    assert.deepEqual(
      splitCommandLine(`fill @3 'hello world'`),
      ["fill", "@3", "hello world"],
    );
    assert.deepEqual(
      splitCommandLine(`eval "document.title + \\"!\\"" --scoped`),
      ["eval", 'document.title + "!"', "--scoped"],
    );
  });

  it("throws on unterminated quotes", () => {
    assert.throws(() => splitCommandLine(`fill @3 "unterminated`), /未闭合的引号/);
  });
});

describe("tokensToBatchRequest & parseBatchInput", () => {
  it("parses positional pre-navigation staging workflow", () => {
    const commands = parseBatchInput([
      "open",
      "network route *analytics* --abort",
      "goto https://example.com",
      "snap -i",
    ]);

    assert.deepEqual(commands, [
      { method: "open" },
      {
        method: "network",
        action: "route",
        url: "*analytics*",
        routeOptions: { abort: true },
      },
      { method: "goto", url: "https://example.com" },
      { method: "snap", interactive: true },
    ]);
  });

  it("parses --stdin JSONL (objects, token arrays, strings) and plain lines", () => {
    const stdin = [
      '{"method":"open"}',
      '["network","route","*test*","--abort"]',
      '"goto example.com"',
      "snap -i -c",
      "",
    ].join("\n");

    const commands = parseBatchInput([], stdin);
    assert.deepEqual(commands, [
      { method: "open" },
      {
        method: "network",
        action: "route",
        url: "*test*",
        routeOptions: { abort: true },
      },
      { method: "goto", url: "https://example.com" },
      { method: "snap", interactive: true, compact: true },
    ]);
  });

  it("forwards snap --diff through batch token parsing (#292)", () => {
    const commands = parseBatchInput(["snap --diff --tab t1"]);
    assert.deepEqual(commands, [
      { method: "snap", diff: true, tabId: "t1" },
    ]);
  });

  it("rejects nested batch and daemon lifecycle commands", () => {
    assert.throws(() => tokensToBatchRequest(["batch", "open"]), /不支持 "batch"/);
    assert.throws(() => tokensToBatchRequest(["daemon", "stop"]), /不支持 "daemon"/);
    assert.throws(() => tokensToBatchRequest(["shutdown"]), /不支持 "shutdown"/);
    assert.throws(
      () => parseBatchInput([], '{"method":"batch"}\n'),
      /不支持 "batch"/,
    );
  });

  it("rejects empty input or combining positional args with --stdin", () => {
    assert.throws(() => parseBatchInput([]), /缺少批处理命令/);
    assert.throws(() => parseBatchInput([], "   \n\n"), /未包含任何批处理命令/);
    assert.throws(() => parseBatchInput(["open"], "open\n"), /不能同时传入/);
  });
});

describe("batchCommand execution & output", () => {
  it("sends one BatchRequest, prints JSON under --json, and sets exitCode 1 on failure", async () => {
    const sent: BatchRequest[] = [];
    const logs: string[] = [];
    const origLog = console.log;
    const origExitCode = process.exitCode;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    process.exitCode = undefined;

    try {
      const failureResponse: BatchResponse = {
        ok: false,
        total: 3,
        succeeded: 1,
        failed: 1,
        stoppedEarly: true,
        results: [
          { index: 0, method: "open", ok: true, result: { tab: "abcd", url: "about:blank" }, durationMs: 5 },
          { index: 1, method: "click", ok: false, error: { message: "Unknown ref: 99" }, durationMs: 2 },
        ],
      };

      await batchCommand(["open", "click @99", "snap -i"], {
        json: true,
        continueOnError: false,
        send: async (req) => {
          sent.push(req);
          return failureResponse;
        },
      });

      assert.equal(sent.length, 1);
      assert.equal(sent[0].commands.length, 3);
      assert.equal(process.exitCode, 1);
      const parsed = JSON.parse(logs.join("\n")) as BatchResponse;
      assert.equal(parsed.ok, false);
      assert.equal(parsed.results.length, 2);
      assert.equal(parsed.stoppedEarly, true);
    } finally {
      console.log = origLog;
      process.exitCode = origExitCode;
    }
  });

  it("formats human-readable step summaries and forwards --continue-on-error", async () => {
    const sent: BatchRequest[] = [];
    const logs: string[] = [];
    const origLog = console.log;
    const origExitCode = process.exitCode;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    process.exitCode = undefined;

    try {
      const okResponse: BatchResponse = {
        ok: true,
        total: 2,
        succeeded: 2,
        failed: 0,
        results: [
          { index: 0, method: "open", ok: true, result: { tab: "a1b2", url: "about:blank" }, durationMs: 4 },
          { index: 1, method: "network", ok: true, result: { tab: "a1b2", routeCount: 1 }, durationMs: 3 },
        ],
      };

      await batchCommand([], {
        stdin: true,
        continueOnError: true,
        readStdin: async () => "open\nnetwork route *ads* --abort\n",
        send: async (req) => {
          sent.push(req);
          return okResponse;
        },
      });

      assert.equal(sent.length, 1);
      assert.equal(sent[0].continueOnError, true);
      assert.equal(process.exitCode, undefined);
      const out = logs.join("\n");
      assert.match(out, /\[0\] open: ok/);
      assert.match(out, /tab=a1b2/);
      assert.match(out, /\[1\] network: ok/);
      assert.match(out, /Batch succeeded: 2\/2 succeeded, 0 failed/);
    } finally {
      console.log = origLog;
      process.exitCode = origExitCode;
    }
  });

  it("formatBatchSummary includes batch-level error when timed out", () => {
    const lines = formatBatchSummary({
      ok: false,
      total: 2,
      succeeded: 1,
      failed: 0,
      stoppedEarly: true,
      error: { message: "Batch timed out after 50ms" },
      results: [{ index: 0, method: "open", ok: true, result: { tab: "1234" }, durationMs: 40 }],
    });
    assert.ok(lines.some((line) => line.includes("Batch timed out after 50ms")));
    assert.ok(lines.some((line) => line.includes("(stopped early)")));
  });
});

describe("URL-less openCommand & parseArgs batch flags", () => {
  it("parses --stdin and --continue-on-error in parseArgs", () => {
    const parsed = parseArgs(["node", "bb", "batch", "--stdin", "--continue-on-error", "--json"]);
    assert.equal(parsed.command, "batch");
    assert.equal(parsed.flags.stdin, true);
    assert.equal(parsed.flags.continueOnError, true);
    assert.equal(parsed.flags.json, true);
  });

  it("sends open without url when url and tab are omitted", async () => {
    const sent: Request[] = [];
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));

    try {
      await openCommand(undefined, {
        ensure: async () => {},
        send: async (req) => {
          sent.push(req);
          return { result: { tab: "9f01", tabId: "TARGET9F01", url: "about:blank" } };
        },
      });
    } finally {
      console.log = origLog;
    }

    assert.deepEqual(sent, [{ method: "open" }]);
    assert.ok(logs.includes("tab: 9f01"));
    assert.ok(logs.includes("url: about:blank"));
  });

  it("still rejects URL-less open when --tab is provided", async () => {
    await assert.rejects(
      () => openCommand(undefined, { tab: "abcd", ensure: async () => {} }),
      /缺少 URL 参数/,
    );
  });
});

describe("shared CLI/batch request builder parity contract", () => {
  /**
   * Canonical CLI token invocation for every non-disallowed method in shared `COMMANDS`.
   * If a new daemon command is added to `packages/shared/src/commands.ts`, this test
   * fails until a shared builder is registered in `COMMAND_REQUEST_BUILDERS`.
   */
  const METHOD_SAMPLE_TOKENS: Record<string, string[]> = {
    open: ["open", "https://example.com"],
    goto: ["goto", "https://example.com"],
    back: ["back"],
    forward: ["forward"],
    reload: ["reload"],
    close: ["close"],
    snap: ["snap", "-i", "-c", "-d", "3", "-s", "#main"],
    screenshot: ["screenshot", "./shot.png", "--full", "--annotate"],
    pdf: ["pdf", "./out.pdf", "--landscape", "--print-background"],
    get: ["get", "attr", "href", "@5"],
    read: ["read", "https://example.com", "--outline", "--filter", "intro"],
    find: ["find", "role", "Submit", "--name", "Submit", "--limit", "10"],
    eval: ["eval", "document.title", "--scoped", "--args", '{"x":1}'],
    click: ["click", "@1"],
    dblclick: ["dblclick", "@1", "--button", "right"],
    drag: ["drag", "@1", "@2"],
    mouse: ["mouse", "move", "10", "20"],
    hover: ["hover", "@2"],
    fill: ["fill", "@3", "hello world"],
    type: ["type", "@3", "abc"],
    check: ["check", "@4"],
    uncheck: ["uncheck", "@4"],
    select: ["select", "@5", "opt1"],
    press: ["press", "Control+Enter"],
    scroll: ["scroll", "down", "500", "-s", "#list"],
    resize: ["resize", "390", "844", "--scale", "2", "--mobile"],
    emulate: [
      "emulate",
      "--color-scheme", "dark",
      "--reduced-motion", "reduce",
      "--media", "print",
      "--mobile",
      "--scale", "2",
    ],
    clipboard: ["clipboard", "write", "hello", "world"],
    upload: ["upload", "@6", "./file.txt"],
    download: ["download", "wait", "./file.bin"],
    tab_list: ["tab", "list"],
    tab_new: ["tab", "new", "https://example.com", "--isolated-context", "work"],
    tab_select: ["tab", "select", "abcd"],
    session_list: ["session", "list"],
    session_close: ["session", "close", "work"],
    session_close_all: ["session", "close-all"],
    frame: ["frame", "iframe#login"],
    frame_main: ["frame", "main"],
    frame_list: ["frame", "list"],
    dialog: ["dialog", "accept", "ok"],
    network: ["network", "route", "*api*", "--header", "X-Test: 1", "--resource-type", "Fetch"],
    console: ["console", "--since", "last_action"],
    errors: ["errors", "--clear"],
    trace: ["trace", "start", "--screenshots", "--snapshots"],
    record: ["record", "start", "./out.mp4", "--cursor", "--tab", "abcd"],
    cookies: ["cookies", "--filter", "session"],
    storage: ["storage", "list"],
    state: ["state", "save", "batch.json"],
    source: ["source", "grep", "token"],
    auth: ["auth", "login", "demo", "--tab", "abcd"],
  };

  it("covers every non-disallowed method in shared COMMANDS with a registered builder", () => {
    for (const def of COMMANDS) {
      if (DISALLOWED_BATCH_COMMANDS.has(def.method)) {
        assert.throws(
          () => parseBatchInput([], `${JSON.stringify({ method: def.method })}\n`),
          CliUsageError,
          `disallowed method ${def.method} should be rejected in JSONL batch input`,
        );
        continue;
      }

      const tokens = METHOD_SAMPLE_TOKENS[def.method];
      assert.ok(
        tokens,
        `Missing parity sample tokens for COMMANDS method "${def.method}" — register a shared builder and add a parity sample`,
      );

      const cmdName = tokens[0];
      assert.ok(
        COMMAND_REQUEST_BUILDERS[cmdName],
        `CLI command "${cmdName}" for method "${def.method}" must be registered in COMMAND_REQUEST_BUILDERS`,
      );

      const parsed = parseArgs(["node", "bb-browser", ...tokens]);
      const standaloneReq = buildCommandRequest(parsed, { mode: "standalone" });
      const batchReq = tokensToBatchRequest(tokens);

      assert.equal(batchReq.method, def.method);
      assert.deepEqual(batchReq, standaloneReq);
    }
  });

  it("produces identical Request payloads between standalone command handlers and tokensToBatchRequest", async () => {
    const captureStandalone = async (
      invoke: (send: (req: Request) => Promise<Response>) => Promise<void>,
    ): Promise<Request> => {
      const sent: Request[] = [];
      const origLog = console.log;
      console.log = () => {};
      try {
        await invoke(async (req) => {
          sent.push(req);
          return {
            result: {
              tab: "abcd",
              tabs: [],
              frames: [],
              downloads: [],
              sessions: [],
              closed: 1,
              routeCount: 1,
              offline: true,
              recording: true,
              traceStatus: { recording: true, eventCount: 0 },
              exported: true,
              path: "/tmp/out",
            },
          };
        });
      } finally {
        console.log = origLog;
      }
      assert.equal(sent.length, 1);
      return sent[0];
    };

    const cases: Array<{
      name: string;
      tokens: string[];
      invoke: (send: (req: Request) => Promise<Response>) => Promise<void>;
      expected: Request;
    }> = [
      {
        name: "tab new --isolated-context work",
        tokens: ["tab", "new", "--isolated-context", "work"],
        invoke: (send) =>
          tabCommand(["new"], { isolatedContext: "work", ensure: async () => {}, send }),
        expected: { method: "tab_new", isolatedContext: "work", session: "work" },
      },
      {
        name: "frame list",
        tokens: ["frame", "list"],
        invoke: (send) => frameListCommand({ ensure: async () => {}, send }),
        expected: { method: "frame_list" },
      },
      {
        name: "download list",
        tokens: ["download", "list"],
        invoke: (send) => downloadCommand("list", undefined, { ensure: async () => {}, send }),
        expected: { method: "download", action: "list" },
      },
      {
        name: "download wait ./file.bin",
        tokens: ["download", "wait", "./file.bin"],
        invoke: (send) => downloadCommand("wait", "./file.bin", { ensure: async () => {}, send }),
        expected: { method: "download", action: "wait", path: path.resolve("./file.bin") },
      },
      {
        name: "network offline on",
        tokens: ["network", "offline", "on"],
        invoke: (send) => networkCommand("offline", "on", { send }),
        expected: { method: "network", action: "offline", offline: true },
      },
      {
        name: 'network route *api* --header "X-Test: 1" --resource-type Fetch',
        tokens: ["network", "route", "*api*", "--header", "X-Test: 1", "--resource-type", "Fetch"],
        invoke: (send) =>
          networkCommand("route", "*api*", {
            headers: ["X-Test: 1"],
            resourceType: "Fetch",
            send,
          }),
        expected: {
          method: "network",
          action: "route",
          url: "*api*",
          routeOptions: {
            headers: { "X-Test": "1" },
            resourceType: "Fetch",
          },
        },
      },
      {
        name: "trace start --screenshots --snapshots",
        tokens: ["trace", "start", "--screenshots", "--snapshots"],
        invoke: (send) =>
          traceCommand("start", { screenshots: true, snapshots: true, send }),
        expected: {
          method: "trace",
          action: "start",
          screenshots: true,
          snapshots: true,
        },
      },
      {
        name: "trace export ./out.zip",
        tokens: ["trace", "export", "./out.zip"],
        invoke: (send) =>
          traceCommand("export", { path: "./out.zip", send }),
        expected: {
          method: "trace",
          action: "export",
          path: path.resolve("./out.zip"),
        },
      },
      {
        name: "record start ./out.mp4 --cursor --tab abcd",
        tokens: ["record", "start", "./out.mp4", "--cursor", "--tab", "abcd"],
        invoke: (send) =>
          recordCommand("start", "./out.mp4", { cursor: true, tabId: "abcd", send }),
        expected: {
          method: "record",
          action: "start",
          path: path.resolve("./out.mp4"),
          cursor: true,
          tabId: "abcd",
        },
      },
      {
        name: "session list",
        tokens: ["session", "list"],
        invoke: (send) => sessionCommand(["list"], { ensure: async () => {}, send }),
        expected: { method: "session_list" },
      },
      {
        name: "session close work",
        tokens: ["session", "close", "work"],
        invoke: (send) => sessionCommand(["close", "work"], { ensure: async () => {}, send }),
        expected: { method: "session_close", session: "work" },
      },
      {
        name: "auth login demo --tab abcd",
        tokens: ["auth", "login", "demo", "--tab", "abcd"],
        invoke: (send) => authCommand(["login", "demo"], { tabId: "abcd", ensure: async () => {}, send }),
        expected: { method: "auth", action: "login", profile: "demo", tabId: "abcd" },
      },
    ];

    for (const tc of cases) {
      const standaloneReq = await captureStandalone(tc.invoke);
      const batchReq = tokensToBatchRequest(tc.tokens);
      assert.deepEqual(batchReq, tc.expected, `batch request mismatch for ${tc.name}`);
      assert.deepEqual(standaloneReq, batchReq, `standalone/batch parity mismatch for ${tc.name}`);
    }
  });

  it("shares command-specific validation & path normalization in batch mode", () => {
    assert.throws(
      () => tokensToBatchRequest(["tab", "new", "--isolated-context", "../bad"]),
      /session name/i,
    );
    assert.throws(
      () => tokensToBatchRequest(["network", "offline", "maybe"]),
      /Invalid offline state/,
    );
    assert.throws(
      () => tokensToBatchRequest(["network", "route", "*api*", "--header", "MalformedHeader"]),
      /Invalid --header/,
    );
    assert.throws(
      () => tokensToBatchRequest(["upload", "@5", "./file.txt", "--nth", "0"]),
      /--nth/,
    );
    assert.deepEqual(tokensToBatchRequest(["upload", "@5", "./file.txt"]), {
      method: "upload",
      ref: "5",
      files: [path.resolve("./file.txt")],
    });
  });

  it("forwards network requests filter/limit in batch and validates before building", () => {
    const request = tokensToBatchRequest([
      "network",
      "requests",
      "api",
      "--filter",
      "api",
      "--limit",
      "5",
    ]);
    assert.equal(request.method, "network");
    assert.equal(request.action, "requests");
    assert.equal(request.filter, "api");
    assert.equal(request.limit, 5);

    assert.throws(
      () => tokensToBatchRequest(["network", "requests", "api", "--filter", "other"]),
      /Conflicting network filters/,
    );
    assert.throws(
      () => tokensToBatchRequest(["network", "requests", "--limit", "1.5"]),
      /Invalid --limit "1\.5"/,
    );
    assert.throws(
      () => tokensToBatchRequest(["network", "requests", "--limit", "abc"]),
      /Invalid --limit "abc"/,
    );
  });

  it("rejects local-only subcommands and commands in batch mode with CliUsageError", () => {
    for (const tokens of [
      ["auth", "save", "demo"],
      ["auth", "list"],
      ["auth", "delete", "demo"],
      ["site", "list"],
      ["site", "update"],
      ["site", "recommend"],
      ["site", "reddit/thread"],
      ["config", "get"],
      ["guide"],
      ["star"],
      ["status"],
      ["wait", "25"],
    ]) {
      assert.throws(
        () => tokensToBatchRequest(tokens),
        CliUsageError,
        `expected CliUsageError for local-only command: ${tokens.join(" ")}`,
      );
    }
  });

  it("rejects CLI-only polling, wait, and output flags in batch mode with CliUsageError", () => {
    for (const tokens of [
      ["open", "https://example.com", "--wait-for", ".ready"],
      ["open", "https://example.com", "--wait-network-idle"],
      ["goto", "https://example.com", "--wait-for", ".ready"],
      ["goto", "https://example.com", "--wait-network-idle"],
      ["snap", "-i", "--wait-for", "#app"],
      ["click", "@1", "--wait-network-idle"],
      ["fill", "@2", "react", "--wait-for", ".option"],
      ["fill", "@2", "react", "--wait-network-idle"],
      ["type", "@2", "hello", "--wait-network-idle"],
      ["press", "Enter", "--wait-for", ".done"],
      ["press", "Enter", "--wait-network-idle"],
      ["screenshot", "./shot.png", "--wait-network-idle"],
      ["snap", "--jq", ".data"],
      ["snap", "--openclaw"],
    ]) {
      assert.throws(
        () => tokensToBatchRequest(tokens),
        CliUsageError,
        `expected CliUsageError for CLI-only flag: ${tokens.join(" ")}`,
      );
    }
  });
});
