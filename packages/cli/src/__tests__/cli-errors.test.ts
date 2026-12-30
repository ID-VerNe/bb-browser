/**
 * #160 §2/§3: validation errors under `--json` keep a machine-readable JSON
 * contract, and `--jq` is rejected on commands outside the supported set.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DaemonHttpError, PROTOCOL_VERSION } from "@bb-browser/shared";
import {
  CliCommandError,
  CliUsageError,
  argvWantsJson,
  extractCliErrorContext,
  isJqSupportedCommand,
  renderCliErrorJson,
  renderCliFailureLines,
  renderCliUsageText,
  reportCommandFailure,
  unwrapCommandResponse,
} from "../cli-errors.js";
import { parseArgs } from "../parse-args.js";

describe("CliUsageError rendering (#160 §2)", () => {
  it("JSON error keeps the main-catch shape { error: { message } }", () => {
    const err = new CliUsageError('错误：未知属性 "bogus"', "支持的属性：text, url");
    const payload = JSON.parse(renderCliErrorJson(err.message));
    assert.deepEqual(payload, { error: { message: '错误：未知属性 "bogus"' } });
    assert.equal(typeof payload.error.message, "string");
  });

  it("text path preserves the original stderr lines verbatim", () => {
    const err = new CliUsageError(
      "错误：缺少 ref 参数",
      "用法：bb-browser click <ref> --tab <tabId>",
    );
    assert.deepEqual(renderCliUsageText(err), [
      "错误：缺少 ref 参数",
      "用法：bb-browser click <ref> --tab <tabId>",
    ]);
  });

  it("text path without usage is a single line", () => {
    const err = new CliUsageError("Missing --tab. Run 'bb-browser tab list' to see open tabs.");
    assert.deepEqual(renderCliUsageText(err), [
      "Missing --tab. Run 'bb-browser tab list' to see open tabs.",
    ]);
  });

  it("argvWantsJson detects --json, --json=true, --jq and inline forms", () => {
    assert.equal(argvWantsJson(["node", "bb", "--json", "fill"]), true);
    assert.equal(argvWantsJson(["node", "bb", "--json=true", "fill"]), true);
    assert.equal(argvWantsJson(["node", "bb", "--jq", ".x"]), true);
    assert.equal(argvWantsJson(["node", "bb", "--jq=.x"]), true);
    assert.equal(argvWantsJson(["node", "bb", "fill"]), false);
    assert.equal(argvWantsJson(["node", "bb", "--json=maybe"]), false);
  });
});

describe("--jq command scope (#160 §3)", () => {
  it("only site supports --jq", () => {
    assert.equal(isJqSupportedCommand("site"), true);
    for (const cmd of ["snap", "click", "fill", "get", "eval", "network", "tab", "status"]) {
      assert.equal(isJqSupportedCommand(cmd), false, `--jq must be rejected on ${cmd}`);
    }
    assert.equal(isJqSupportedCommand(null), false);
    assert.equal(isJqSupportedCommand(undefined), false);
  });

  it("parses --jq on a non-site command but dispatch rejects it", () => {
    const parsed = parseArgs(["node", "bb", "snap", "--jq", ".x", "--tab", "t1"]);
    assert.equal(parsed.flags.jq, ".x");
    assert.equal(isJqSupportedCommand(parsed.command), false);
  });

  it("parses --jq on site and keeps it supported", () => {
    const parsed = parseArgs(["node", "bb", "site", "reddit/thread", "--jq", ".items"]);
    assert.equal(parsed.flags.jq, ".items");
    assert.equal(isJqSupportedCommand(parsed.command), true);
  });
});

describe("CLI end-to-end validation output (built artifact only)", () => {
  const entry = path.resolve(import.meta.dirname, "../../dist/index.js");

  function run(argv: string[]) {
    const home = mkdtempSync(path.join(tmpdir(), "bb-cli-errors-test-"));
    try {
      return spawnSync(process.execPath, [entry, ...argv], {
        encoding: "utf8",
        timeout: 30000,
        env: { ...process.env, BB_BROWSER_HOME: home, BB_BROWSER_NO_AUTO_UPDATE: "1" },
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  it("emits a parseable JSON error for missing arguments under --json", (t) => {
    if (!existsSync(entry)) {
      t.skip("build the CLI to run this end-to-end validation check");
      return;
    }
    const cases: string[][] = [
      ["fill", "--json"],
      ["get", "bogus", "--json"],
      ["frobnicate", "--json"],
      ["click", "--json", "--tab", "t1"],
      ["goto", "--json", "--tab", "t1"],
    ];
    for (const argv of cases) {
      const result = run(argv);
      assert.notEqual(result.status, 0, `${argv.join(" ")} should exit non-zero`);
      const payload = JSON.parse(result.stdout.trim());
      assert.ok(payload.error?.message, `${argv.join(" ")} should carry error.message`);
      assert.equal(result.stderr.trim(), "", `${argv.join(" ")} JSON error should stay on stdout`);
    }
  });

  it("rejects --jq on non-site commands with a JSON error", (t) => {
    if (!existsSync(entry)) {
      t.skip("build the CLI to run this end-to-end validation check");
      return;
    }
    const result = run(["snap", "--jq", ".x", "--tab", "t1"]);
    assert.notEqual(result.status, 0);
    const payload = JSON.parse(result.stdout.trim());
    assert.match(payload.error.message, /--jq 仅支持 site 命令/);
  });

  it("keeps plain text stderr errors without --json", (t) => {
    if (!existsSync(entry)) {
      t.skip("build the CLI to run this end-to-end validation check");
      return;
    }
    const result = run(["open", "--tab", "t1"]);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout.trim(), "", "text error must not leak to stdout");
    assert.match(result.stderr, /错误：缺少 URL 参数/);
  });

  it("emits a JSON error for site subcommand validation under --json", (t) => {
    if (!existsSync(entry)) {
      t.skip("build the CLI to run this end-to-end validation check");
      return;
    }
    const result = run(["site", "search", "--json"]);
    assert.notEqual(result.status, 0);
    const payload = JSON.parse(result.stdout.trim());
    assert.ok(payload.error?.message || payload.error, "site JSON error payload");
  });
});

describe("command failure tab context (#208)", () => {
  const timeoutMessage = "Timed out after 20ms waiting for: false";

  it("keeps the historical JSON shape when no tab context is attached", () => {
    const payload = JSON.parse(renderCliErrorJson(timeoutMessage));
    assert.deepEqual(payload, { error: { message: timeoutMessage } });
  });

  it("merges tab and tabId into the JSON error object", () => {
    const error = new CliCommandError(timeoutMessage, {
      tab: "abcd",
      tabId: "target-abcd",
    });
    const context = extractCliErrorContext(error);
    assert.ok(context);
    const payload = JSON.parse(renderCliErrorJson(error.message, context));
    assert.deepEqual(payload, {
      error: { message: timeoutMessage, tab: "abcd", tabId: "target-abcd" },
    });
  });

  it("omits empty/duplicate context fields", () => {
    assert.deepEqual(
      JSON.parse(renderCliErrorJson("m", { tab: "abcd", tabId: "abcd" })),
      { error: { message: "m", tab: "abcd" } },
    );
    assert.deepEqual(
      JSON.parse(renderCliErrorJson("m", { tab: "", tabId: "" })),
      { error: { message: "m" } },
    );
  });

  it("extracts context from CliCommandError and plain attached properties", () => {
    const fromClass = extractCliErrorContext(
      new CliCommandError("m", { tab: "a", tabId: "t" }),
    );
    assert.equal(fromClass?.tab, "a");
    assert.equal(fromClass?.tabId, "t");

    const plain = Object.assign(new Error("m"), { tab: "a", tabId: "t" });
    const fromPlain = extractCliErrorContext(plain);
    assert.equal(fromPlain?.tab, "a");
    assert.equal(fromPlain?.tabId, "t");

    assert.equal(extractCliErrorContext(new Error("m")), undefined);
    assert.equal(extractCliErrorContext(null), undefined);
  });

  it("renders the text error line plus a copyable tab line", () => {
    assert.deepEqual(renderCliFailureLines("boom"), ["错误：boom"]);
    assert.deepEqual(renderCliFailureLines("boom", { tab: "abcd" }), [
      "错误：boom",
      "tab: abcd",
    ]);
  });

  it("reportCommandFailure emits JSON to stdout and returns exit code 1", () => {
    const logs: string[] = [];
    const errors: string[] = [];
    const originalLog = console.log;
    const originalError = console.error;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));
    try {
      const code = reportCommandFailure(
        new CliCommandError(timeoutMessage, { tab: "abcd", tabId: "target-abcd" }),
        true,
      );
      assert.equal(code, 1);
      assert.equal(errors.length, 0, "JSON errors must stay on stdout");
      assert.equal(logs.length, 1);
      assert.deepEqual(JSON.parse(logs[0]), {
        error: { message: timeoutMessage, tab: "abcd", tabId: "target-abcd" },
      });
    } finally {
      console.log = originalLog;
      console.error = originalError;
    }
  });

  it("reportCommandFailure emits tab text to stderr without JSON", () => {
    const logs: string[] = [];
    const errors: string[] = [];
    const originalLog = console.log;
    const originalError = console.error;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));
    try {
      const code = reportCommandFailure(
        new CliCommandError(timeoutMessage, { tab: "abcd" }),
        false,
      );
      assert.equal(code, 1);
      assert.equal(logs.length, 0, "text errors must stay on stderr");
      assert.deepEqual(errors, [`错误：${timeoutMessage}`, "tab: abcd"]);
    } finally {
      console.log = originalLog;
      console.error = originalError;
    }
  });

  it("reportCommandFailure preserves plain-error text output", () => {
    const errors: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));
    try {
      const code = reportCommandFailure(new Error("boom"), false);
      assert.equal(code, 1);
      assert.deepEqual(errors, ["错误：boom"]);
    } finally {
      console.error = originalError;
    }
  });
});

describe("DaemonHttpError and unwrapCommandResponse rendering", () => {
  it("renders DaemonHttpError as clean multiline recovery lines in text mode without raw JSON or escaped newlines", () => {
    const httpErr = DaemonHttpError.fromResponse(
      503,
      JSON.stringify({
        error: {
          message: "Chrome not connected (CDP at 127.0.0.1:9222)\nManaged Chrome exited; daemon is restarting it.",
          hint: "Managed Chrome exited; daemon is restarting it.",
          connectionState: "lost",
          chromeState: "backoff",
          launchCommand: 'chrome --remote-debugging-port=9222',
        },
      }),
    );

    const lines = renderCliFailureLines(httpErr.message, extractCliErrorContext(httpErr));
    assert.deepEqual(lines, [
      "错误：Chrome not connected (CDP at 127.0.0.1:9222)",
      "Hint: Managed Chrome exited; daemon is restarting it.",
      "Launch: chrome --remote-debugging-port=9222",
    ]);
    assert.equal(lines.join("\n").includes("\\n"), false);
    assert.equal(lines.join("\n").includes("Daemon HTTP"), false);
  });

  it("renders DaemonHttpError as flat non-double-encoded JSON under --json", () => {
    const httpErr = DaemonHttpError.fromResponse(
      503,
      JSON.stringify({
        error: {
          message: "Chrome not connected (CDP at 127.0.0.1:9222)",
          hint: "Start Chrome with remote debugging.",
          connectionState: "never_connected",
          chromeState: "failed",
          launchCommand: "chrome --remote-debugging-port=9222",
        },
      }),
    );

    const logs: string[] = [];
    const errors: string[] = [];
    const originalLog = console.log;
    const originalError = console.error;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));
    try {
      const code = reportCommandFailure(httpErr, true);
      assert.equal(code, 1);
      assert.deepEqual(errors, []);
      assert.equal(logs.length, 1);
      const parsed = JSON.parse(logs[0]);
      assert.deepEqual(parsed, {
        error: {
          message: "Chrome not connected (CDP at 127.0.0.1:9222)",
          hint: "Start Chrome with remote debugging.",
          connectionState: "never_connected",
          chromeState: "failed",
          launchCommand: "chrome --remote-debugging-port=9222",
        },
      });
      assert.equal("success" in parsed, false);
    } finally {
      console.log = originalLog;
      console.error = originalError;
    }
  });

  it("unwrapCommandResponse returns result on success and throws CliCommandError with structured fields on error", () => {
    const ok = unwrapCommandResponse({ result: { tab: "ab12", title: "Home" } });
    assert.equal(ok.tab, "ab12");

    assert.throws(
      () =>
        unwrapCommandResponse(
          {
            error: {
              message: "Tab not found",
              hint: "Run tab list",
              action: "bb-browser tab list",
            },
          },
          "fallback",
        ),
      (err: unknown) => {
        assert.ok(err instanceof CliCommandError);
        assert.equal(err.message, "Tab not found");
        assert.equal(err.context.hint, "Run tab list");
        assert.equal(err.context.action, "bb-browser tab list");
        return true;
      },
    );

    assert.throws(
      () => unwrapCommandResponse({}, "missing result"),
      (err: unknown) => err instanceof CliCommandError && err.message === "missing result",
    );
  });

  it("guarantees zero files under packages/cli/src/commands/ call process.exit(1) directly", () => {
    const commandsDir = path.resolve(import.meta.dirname, "../commands");
    const files = readdirSync(commandsDir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
    assert.ok(files.length >= 20, "expected CLI command files");
    for (const file of files) {
      const content = readFileSync(path.join(commandsDir, file), "utf8");
      assert.equal(
        /\bprocess\.exit\s*\(/.test(content),
        false,
        `${file} must not call process.exit() directly`,
      );
    }
  });
});

describe("CLI end-to-end daemon error handling (built artifact only)", () => {
  const entry = path.resolve(import.meta.dirname, "../../dist/index.js");

  function getBuiltVersion(): string {
    const res = spawnSync(process.execPath, [entry, "--version"], { encoding: "utf8" });
    return res.stdout.trim();
  }

  const mockCdpWsUrl = "ws://127.0.0.1:9222/devtools/browser/mock";

  function spawnCliAsync(argv: string[], home: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [entry, ...argv], {
        env: {
          ...process.env,
          BB_BROWSER_HOME: home,
          BB_BROWSER_CDP_URL: mockCdpWsUrl,
          BB_BROWSER_NO_AUTO_UPDATE: "1",
          BB_BROWSER_NO_CHROME: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (d) => { stdout += d; });
      child.stderr.on("data", (d) => { stderr += d; });
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, stdout, stderr }));
    });
  }

  async function withMockDaemon(
    commandHandler: (reqBody: Record<string, unknown>, res: import("node:http").ServerResponse) => void,
    runTest: (home: string) => Promise<void>,
  ) {
    const token = "test-daemon-token";
    const builtVersion = getBuiltVersion();
    const dummy = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 60000)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    const server = createServer((req, res) => {
      if (req.url === "/status") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            running: true,
            cdpConnected: true,
            cdpReconnecting: false,
            uptime: 10,
            protocolVersion: PROTOCOL_VERSION,
            version: builtVersion,
          }),
        );
        return;
      }
      if (req.url === "/command") {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(Buffer.from(c)));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
          commandHandler(parsed, res);
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const home = mkdtempSync(path.join(tmpdir(), "bb-cli-mock-daemon-"));
    writeFileSync(
      path.join(home, "daemon.json"),
      JSON.stringify({
        pid: dummy.pid,
        host: "127.0.0.1",
        port,
        token,
        cdpHost: "127.0.0.1",
        cdpPort: 9222,
        cdpWsUrl: mockCdpWsUrl,
      }),
    );
    try {
      await runTest(home);
    } finally {
      dummy.kill();
      rmSync(home, { recursive: true, force: true });
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it("formats simulated HTTP 503 cleanly in both text and --json modes", async (t) => {
    if (!existsSync(entry)) {
      t.skip("build the CLI to run this end-to-end check");
      return;
    }

    await withMockDaemon(
      (_body, res) => {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              message: "Chrome not connected (CDP at 127.0.0.1:9222)\nManaged Chrome exited; daemon is restarting it.",
              hint: "Managed Chrome exited; daemon is restarting it.",
              connectionState: "lost",
              chromeState: "backoff",
              launchCommand: "chrome --remote-debugging-port=9222",
            },
          }),
        );
      },
      async (home) => {
        const textRes = await spawnCliAsync(["snap", "--tab", "t1"], home);
        assert.equal(textRes.status, 1);
        assert.equal(textRes.stdout.trim(), "");
        assert.match(textRes.stderr, /错误：Chrome not connected \(CDP at 127\.0\.0\.1:9222\)/);
        assert.match(textRes.stderr, /Hint: Managed Chrome exited; daemon is restarting it\./);
        assert.match(textRes.stderr, /Launch: chrome --remote-debugging-port=9222/);
        assert.equal(textRes.stderr.includes("\\n"), false);
        assert.equal(textRes.stderr.includes("Daemon HTTP"), false);

        const jsonRes = await spawnCliAsync(["snap", "--tab", "t1", "--json"], home);
        assert.equal(jsonRes.status, 1);
        assert.equal(jsonRes.stderr.trim(), "");
        const payload = JSON.parse(jsonRes.stdout.trim());
        assert.equal(payload.error.hint, "Managed Chrome exited; daemon is restarting it.");
        assert.equal(payload.error.launchCommand, "chrome --remote-debugging-port=9222");
        assert.equal(payload.error.connectionState, "lost");
        assert.equal(payload.error.chromeState, "backoff");
        assert.equal("success" in payload, false);
      },
    );
  });

  it("exits 1 with unified { error: { message } } JSON and empty stderr for command errors under --json", async (t) => {
    if (!existsSync(entry)) {
      t.skip("build the CLI to run this end-to-end check");
      return;
    }

    await withMockDaemon(
      (body, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: `Simulated failure for ${String(body.method)}` } }));
      },
      async (home) => {
        const siteDir = path.join(home, "sites", "reddit");
        mkdirSync(siteDir, { recursive: true });
        writeFileSync(
          path.join(siteDir, "thread.js"),
          "/* @meta\n{\"name\":\"reddit/thread\",\"description\":\"Test\",\"domain\":\"www.reddit.com\",\"args\":{}}\n*/\nasync function() { return {}; }\n",
        );

        const cases: string[][] = [
          ["snap", "--tab", "t1", "--json"],
          ["open", "https://example.com", "--json"],
          ["click", "1", "--tab", "t1", "--json"],
          ["eval", "1+1", "--tab", "t1", "--json"],
          ["close", "--tab", "t1", "--json"],
          ["network", "requests", "--tab", "t1", "--json"],
          ["console", "--tab", "t1", "--json"],
          ["cookies", "--tab", "t1", "--json"],
          ["errors", "--tab", "t1", "--json"],
          ["source", "grep", "foo", "--tab", "t1", "--json"],
          ["trace", "status", "--json"],
          ["tab", "list", "--json"],
          ["site", "run", "reddit/thread", "--json"],
        ];

        for (const argv of cases) {
          const result = await spawnCliAsync(argv, home);
          assert.equal(result.status, 1, `${argv.join(" ")} must exit with code 1`);
          assert.equal(result.stderr.trim(), "", `${argv.join(" ")} must not write to stderr under --json`);
          const payload = JSON.parse(result.stdout.trim());
          assert.equal(typeof payload.error?.message, "string", `${argv.join(" ")} must output error.message`);
          assert.match(
            payload.error.message,
            /^Simulated failure for /,
            `${argv.join(" ")} must propagate the mock daemon error`,
          );
          assert.equal("success" in payload, false, `${argv.join(" ")} must not include success: false`);
        }
      },
    );
  });

  it("forwards error.code in --json mode and omits it when absent", () => {
    const withCode = JSON.parse(
      renderCliErrorJson("Element is covered by <div#consent-banner>", { code: "covered" }),
    );
    assert.deepEqual(withCode, {
      error: {
        message: "Element is covered by <div#consent-banner>",
        code: "covered",
      },
    });

    assert.throws(
      () =>
        unwrapCommandResponse({
          error: { message: "Element is read-only: INPUT", code: "read_only" },
        }),
      (err: unknown) => {
        const ctx = extractCliErrorContext(err);
        assert.equal(ctx?.code, "read_only");
        const rendered = JSON.parse(
          renderCliErrorJson((err as Error).message, ctx),
        );
        assert.deepEqual(rendered, {
          error: { message: "Element is read-only: INPUT", code: "read_only" },
        });
        return true;
      },
    );
  });

  it("outputs error.code in --json mode and sends force: true to the daemon end-to-end", async (t) => {
    if (!existsSync(entry)) {
      t.skip("build the CLI to run this end-to-end check");
      return;
    }

    const receivedRequests: Array<Record<string, unknown>> = [];
    await withMockDaemon(
      (body, res) => {
        receivedRequests.push(body);
        res.writeHead(200, { "Content-Type": "application/json" });
        if (body.force === true) {
          res.end(JSON.stringify({ result: { tab: "t1", seq: 1 } }));
        } else {
          res.end(
            JSON.stringify({
              error: {
                message: "Element is covered by <div#consent-banner>",
                code: "covered",
              },
            }),
          );
        }
      },
      async (home) => {
        const blocked = await spawnCliAsync(["click", "@1", "--tab", "t1", "--json"], home);
        assert.equal(blocked.status, 1);
        assert.equal(blocked.stderr.trim(), "");
        const blockedPayload = JSON.parse(blocked.stdout.trim());
        assert.deepEqual(blockedPayload, {
          error: {
            message: "Element is covered by <div#consent-banner>",
            code: "covered",
          },
        });

        const forcedClick = await spawnCliAsync(["click", "@1", "--force", "--tab", "t1", "--json"], home);
        assert.equal(forcedClick.status, 0);
        const forcedFill = await spawnCliAsync(["fill", "@2", "abc", "--force", "--tab", "t1", "--json"], home);
        assert.equal(forcedFill.status, 0);
        const forcedType = await spawnCliAsync(["type", "@3", "xyz", "--force", "--tab", "t1", "--json"], home);
        assert.equal(forcedType.status, 0);

        assert.equal(receivedRequests[0]?.force, undefined);
        assert.equal(receivedRequests[1]?.method, "click");
        assert.equal(receivedRequests[1]?.force, true);
        assert.equal(receivedRequests[2]?.method, "fill");
        assert.equal(receivedRequests[2]?.force, true);
        assert.equal(receivedRequests[3]?.method, "type");
        assert.equal(receivedRequests[3]?.force, true);
      },
    );
  });
});
