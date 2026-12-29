import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  COMMANDS,
  DaemonHttpError,
  DaemonTimeoutError,
  commandToJsonSchema,
  type Request,
  type Response,
} from "@bb-browser/shared";
import { parseArgs } from "../parse-args.js";
import {
  buildMcpTools,
  buildRequestFromMcpArgs,
  formatMcpErrorResult,
  formatMcpToolResult,
  getMcpCommands,
  mcpCommand,
  parseGroupFilter,
  redirectConsoleToStderr,
} from "../commands/mcp.js";
import { getDefaultCdpOptions, resetDaemonCacheForTests } from "../daemon-manager.js";
import { getDefaultSession, setDefaultSession } from "../client.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../../..");
const BUNDLED_CLI_PATH = path.join(REPO_ROOT, "dist", "cli.js");
const WORKSPACE_CLI_PATH = path.join(REPO_ROOT, "packages", "cli", "dist", "index.js");
const CLI_ENTRY_PATH = existsSync(BUNDLED_CLI_PATH) ? BUNDLED_CLI_PATH : WORKSPACE_CLI_PATH;

interface JsonRpcResponse {
  jsonrpc: string;
  id?: number | string | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
}

/**
 * Helper to drive an in-process `mcpCommand` session over PassThrough streams
 * and collect all newline-delimited JSON-RPC frames written to stdout.
 */
async function runInProcessMcpSession(
  messages: unknown[],
  options: Parameters<typeof mcpCommand>[0] = {},
): Promise<{ responses: JsonRpcResponse[]; rawStdout: string }> {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const chunks: Buffer[] = [];
  stdout.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));

  const serverDone = mcpCommand({
    ...options,
    stdin,
    stdout,
    registerSignalHandlers: false,
  });

  // Give server.connect(transport) a tick to attach listeners before writing.
  await new Promise((r) => setImmediate(r));

  for (const msg of messages) {
    stdin.write(`${JSON.stringify(msg)}\n`);
  }

  // Wait until every request with an `id` has produced a response on stdout.
  const expectedResponses = messages.filter(
    (m) => m && typeof m === "object" && "id" in (m as Record<string, unknown>),
  ).length;

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const currentLines = Buffer.concat(chunks)
      .toString("utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0);
    if (currentLines.length >= expectedResponses) {
      break;
    }
    await new Promise((r) => setTimeout(r, 10));
  }

  stdin.end();
  await serverDone;

  const rawStdout = Buffer.concat(chunks).toString("utf8");
  const lines = rawStdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const responses = lines.map((line) => JSON.parse(line) as JsonRpcResponse);
  return { responses, rawStdout };
}

describe("MCP CLI argument parsing", () => {
  it("parses mcp subcommand, --mcp flag, --group, --session, --port, and --cdp-host", () => {
    const sub = parseArgs([
      "node",
      "bb-browser",
      "mcp",
      "--group",
      "navigate,observe,interact,site",
      "--session",
      "work",
      "--port",
      "9333",
      "--cdp-host",
      "127.0.0.1",
    ]);
    assert.equal(sub.command, "mcp");
    assert.equal(sub.flags.group, "navigate,observe,interact,site");
    assert.equal(sub.flags.session, "work");
    assert.equal(sub.flags.port, 9333);
    assert.equal(sub.flags.cdpHost, "127.0.0.1");

    const flagOnly = parseArgs([
      "node",
      "bb-browser",
      "--mcp",
      "--group=navigate,site",
    ]);
    assert.equal(flagOnly.command, null);
    assert.equal(flagOnly.flags.mcp, true);
    assert.equal(flagOnly.flags.group, "navigate,site");
  });
});

describe("MCP schema generation and --group filtering", () => {
  it("dynamically builds tools matching COMMANDS and commandToJsonSchema", () => {
    const commands = getMcpCommands();
    const tools = buildMcpTools(commands);

    assert.equal(tools.length, COMMANDS.length);
    for (let i = 0; i < COMMANDS.length; i++) {
      const cmd = COMMANDS[i];
      const tool = tools[i];
      assert.equal(tool.name, cmd.method);
      assert.equal(tool.description, cmd.description);
      assert.deepEqual(tool.inputSchema, JSON.parse(commandToJsonSchema(cmd)));
    }
  });

  it("filters tools by --group and rejects invalid groups", () => {
    const filtered = getMcpCommands("navigate,observe,interact,site");
    assert.ok(filtered.length > 0);
    assert.ok(filtered.length < COMMANDS.length);
    for (const cmd of filtered) {
      assert.ok(
        ["navigate", "observe", "interact", "site"].includes(cmd.group),
        `unexpected group ${cmd.group}`,
      );
    }

    assert.throws(() => parseGroupFilter(""), /requires at least one group/);
    assert.throws(() => parseGroupFilter("navigate,bogus"), /Unknown MCP tool group/);
  });
});

describe("MCP parameter-to-Request mapping", () => {
  it("maps tab -> tabId, network.method -> httpMethod, trace.type -> traceType, and screenshot includeBase64", () => {
    const clickCmd = COMMANDS.find((c) => c.method === "click")!;
    const clickReq = buildRequestFromMcpArgs(clickCmd, { ref: "3", tab: "8c08" });
    assert.deepEqual(clickReq, {
      method: "click",
      ref: "3",
      tabId: "8c08",
    });

    const networkCmd = COMMANDS.find((c) => c.method === "network")!;
    const networkReq = buildRequestFromMcpArgs(networkCmd, {
      action: "requests",
      method: "POST",
      tab: "8c08",
    });
    assert.equal(networkReq.method, "network");
    assert.equal(networkReq.httpMethod, "POST");
    assert.equal(networkReq.tabId, "8c08");

    const traceCmd = COMMANDS.find((c) => c.method === "trace")!;
    const traceReq = buildRequestFromMcpArgs(traceCmd, {
      action: "events",
      type: "request",
      tab: "8c08",
    });
    assert.equal(traceReq.method, "trace");
    assert.equal(traceReq.traceType, "request");
    assert.equal(traceReq.tabId, "8c08");
    assert.equal("type" in traceReq, false);

    const screenshotCmd = COMMANDS.find((c) => c.method === "screenshot")!;
    const screenshotReq = buildRequestFromMcpArgs(screenshotCmd, {
      tab: "8c08",
      fullPage: true,
    });
    assert.deepEqual(screenshotReq, {
      method: "screenshot",
      tabId: "8c08",
      fullPage: true,
      includeBase64: true,
    });
  });
});

describe("MCP result and error formatting", () => {
  it("converts screenshot PNG data URL responses into MCP image content blocks", () => {
    const fakeBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const formatted = formatMcpToolResult("screenshot", {
      result: {
        tab: "8c08",
        fullPage: false,
        dataUrl: `data:image/png;base64,${fakeBase64}`,
      },
    });

    assert.equal(formatted.isError, undefined);
    assert.equal(formatted.content[0].type, "image");
    assert.deepEqual(formatted.content[0], {
      type: "image",
      data: fakeBase64,
      mimeType: "image/png",
    });
    assert.equal(formatted.content[1].type, "text");
    assert.deepEqual(JSON.parse((formatted.content[1] as { text: string }).text), {
      tab: "8c08",
      fullPage: false,
    });
  });

  it("formats non-screenshot results as structured JSON text blocks", () => {
    const formatted = formatMcpToolResult("open", {
      result: { tab: "8c08", url: "https://example.com", title: "Example" },
    });
    assert.equal(formatted.isError, undefined);
    assert.equal(formatted.content.length, 1);
    assert.equal(formatted.content[0].type, "text");
    assert.deepEqual(JSON.parse((formatted.content[0] as { text: string }).text), {
      tab: "8c08",
      url: "https://example.com",
      title: "Example",
    });
  });

  it("sets isError: true for DaemonHttpError, DaemonTimeoutError, and daemon error envelopes", () => {
    const httpErr = formatMcpErrorResult(
      new DaemonHttpError({
        statusCode: 403,
        message: "Domain blocked by --allowed-domains",
        rawBody: '{"error":{"message":"Domain blocked by --allowed-domains"}}',
        hint: "Add domain to --allowed-domains",
      }),
    );
    assert.equal(httpErr.isError, true);
    const parsedHttp = JSON.parse((httpErr.content[0] as { text: string }).text);
    assert.equal(parsedHttp.statusCode, 403);
    assert.equal(parsedHttp.error, "Domain blocked by --allowed-domains");

    const timeoutErr = formatMcpErrorResult(new DaemonTimeoutError(5000));
    assert.equal(timeoutErr.isError, true);
    const parsedTimeout = JSON.parse((timeoutErr.content[0] as { text: string }).text);
    assert.equal(parsedTimeout.timeoutMs, 5000);

    const daemonErr = formatMcpToolResult("click", {
      error: { message: "Unknown ref: 3. Run snapshot first." },
    });
    assert.equal(daemonErr.isError, true);
    assert.match((daemonErr.content[0] as { text: string }).text, /Unknown ref: 3/);
  });
});

describe("MCP JSON-RPC protocol session", () => {
  it("completes initialize, tools/list, and tools/call over stdio with group scoping and error propagation", async () => {
    const receivedRequests: Request[] = [];
    const fakeBase64 = "AAAA";

    const send = async (req: Request): Promise<Response> => {
      receivedRequests.push(req);
      if (req.method === "screenshot") {
        return {
          result: {
            tab: "8c08",
            dataUrl: `data:image/png;base64,${fakeBase64}`,
          },
        };
      }
      if (req.method === "open" && req.url === "https://blocked.example") {
        throw new DaemonHttpError({
          statusCode: 403,
          message: "Blocked domain",
          rawBody: '{"error":{"message":"Blocked domain"}}',
        });
      }
      return {
        result: { tab: "8c08", url: "https://example.com" },
      };
    };

    try {
      const { responses, rawStdout } = await runInProcessMcpSession(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2024-11-05",
              capabilities: {},
              clientInfo: { name: "test-client", version: "1.0.0" },
            },
          },
          {
            jsonrpc: "2.0",
            method: "notifications/initialized",
          },
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/list",
          },
          {
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: {
              name: "screenshot",
              arguments: { tab: "8c08", fullPage: true },
            },
          },
          {
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: {
              name: "open",
              arguments: { url: "https://blocked.example" },
            },
          },
        ],
        {
          groups: "navigate,observe",
          session: "mcp-test-session",
          port: 9444,
          cdpHost: "127.0.0.1",
          send,
        },
      );

      // Every single non-empty line on stdout must be valid JSON-RPC 2.0
      for (const line of rawStdout.split("\n").filter((l) => l.trim().length > 0)) {
        const parsed = JSON.parse(line) as JsonRpcResponse;
        assert.equal(parsed.jsonrpc, "2.0");
      }

      assert.equal(getDefaultSession(), "mcp-test-session");
      assert.deepEqual(getDefaultCdpOptions(), {
        host: "127.0.0.1",
        port: 9444,
        quiet: true,
      });

      const byId = new Map(responses.map((r) => [r.id, r]));

      // 1. initialize
      const initRes = byId.get(1);
      assert.ok(initRes?.result);
      assert.equal((initRes.result.serverInfo as { name: string }).name, "bb-browser");

      // 2. tools/list
      const listRes = byId.get(2);
      const listedTools = (listRes?.result?.tools ?? []) as Array<{
        name: string;
        inputSchema: unknown;
      }>;
      const expectedCommands = getMcpCommands("navigate,observe");
      assert.deepEqual(
        listedTools.map((t) => t.name),
        expectedCommands.map((c) => c.method),
      );
      for (let i = 0; i < expectedCommands.length; i++) {
        assert.deepEqual(
          listedTools[i].inputSchema,
          JSON.parse(commandToJsonSchema(expectedCommands[i])),
        );
      }

      // 3. tools/call screenshot -> image content block + tab -> tabId
      assert.equal(receivedRequests[0].method, "screenshot");
      assert.equal(receivedRequests[0].tabId, "8c08");
      assert.equal(receivedRequests[0].includeBase64, true);

      const shotRes = byId.get(3)?.result as {
        content: Array<{ type: string; data?: string; mimeType?: string }>;
        isError?: boolean;
      };
      assert.equal(shotRes.isError, undefined);
      assert.deepEqual(shotRes.content[0], {
        type: "image",
        data: fakeBase64,
        mimeType: "image/png",
      });

      // 4. tools/call DaemonHttpError -> isError: true
      const errRes = byId.get(4)?.result as {
        content: Array<{ type: string; text?: string }>;
        isError?: boolean;
      };
      assert.equal(errRes.isError, true);
      assert.match(errRes.content[0].text ?? "", /Blocked domain/);
    } finally {
      setDefaultSession(undefined);
      resetDaemonCacheForTests();
    }
  });

  it("redirects console.log to stderr so stray logs never pollute stdout", () => {
    const stderrLines: unknown[][] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      stderrLines.push(args);
    };
    const restore = redirectConsoleToStderr();
    try {
      console.log("stray-stdout-log");
      assert.equal(stderrLines.length, 1);
      assert.deepEqual(stderrLines[0], ["stray-stdout-log"]);
    } finally {
      restore();
      console.error = origError;
    }
  });
});

describe("MCP bundled dist/cli.js stdio end-to-end", () => {
  async function runBundledMcp(
    cliArgs: string[],
    envOverrides: Record<string, string> = {},
  ): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [CLI_ENTRY_PATH, ...cliArgs], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, ...envOverrides },
      });

      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (d: string) => {
        stdout += d;
        const lines = stdout.split("\n").filter((l) => l.trim().length > 0);
        if (lines.length >= 2) {
          child.stdin.end();
        }
      });
      child.stderr.on("data", (d: string) => {
        stderr += d;
      });
      child.on("error", reject);

      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`Timed out waiting for dist/cli.js ${cliArgs.join(" ")}`));
      }, 10000);

      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });

      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "e2e-test", version: "1.0.0" },
          },
        })}\n`,
      );
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/list",
        })}\n`,
      );
    });
  }

  it("starts cleanly via both `mcp` and `--mcp` with strict stdout JSON-RPC isolation even when update-check cache has a newer version", async () => {
    // Seed a fake HOME with an update-check.json advertising a newer version
    // to prove checkForUpdate never writes anything to stdout in MCP mode.
    const fakeHome = mkdtempSync(path.join(tmpdir(), "bb-mcp-test-"));
    try {
      const bbDir = path.join(fakeHome, ".bb-browser");
      mkdirSync(bbDir, { recursive: true });
      writeFileSync(
        path.join(bbDir, "update-check.json"),
        JSON.stringify({ checkedAt: Date.now(), latest: "9999.1231.235959" }),
        "utf8",
      );

      for (const args of [["mcp"], ["--mcp"], ["--mcp", "--group", "navigate,site"]]) {
        const res = await runBundledMcp(args, {
          HOME: fakeHome,
          USERPROFILE: fakeHome,
          BB_BROWSER_HOME: bbDir,
        });

        assert.equal(res.code, 0, `expected exit code 0 for ${args.join(" ")}, stderr: ${res.stderr}`);
        assert.ok(!res.stdout.includes("AI Agent 浏览器自动化工具"), "must not print HELP_TEXT");

        const lines = res.stdout
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => l.length > 0);
        assert.equal(lines.length, 2, `expected 2 JSON-RPC lines for ${args.join(" ")}`);

        const parsed = lines.map((line) => JSON.parse(line) as JsonRpcResponse);
        assert.equal(parsed[0].jsonrpc, "2.0");
        assert.equal(parsed[0].id, 1);
        assert.equal(parsed[1].jsonrpc, "2.0");
        assert.equal(parsed[1].id, 2);

        const tools = (parsed[1].result?.tools ?? []) as Array<{ name: string }>;
        if (args.includes("navigate,site")) {
          assert.deepEqual(
            tools.map((t) => t.name),
            getMcpCommands("navigate,site").map((c) => c.method),
          );
        } else {
          assert.equal(tools.length, COMMANDS.length);
        }
      }
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});
