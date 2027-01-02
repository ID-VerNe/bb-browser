import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import http from "node:http";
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
  MCP_WAIT_TOOL,
  buildMcpTools,
  buildRequestFromMcpArgs,
  executeMcpWaitTool,
  formatMcpErrorResult,
  formatMcpToolResult,
  getMcpCommands,
  getMcpTools,
  isHostHeaderAllowed,
  isLoopbackHost,
  mcpCommand,
  parseGroupFilter,
  parseImageResponseMode,
  redirectConsoleToStderr,
  resolveAllowedHosts,
  resolveMcpWaitArgs,
  startMcpHttpServer,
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

  it("parses --http-port, --host, --allowed-hosts, and --image-responses while keeping --port for CDP", () => {
    const parsed = parseArgs([
      "node",
      "bb-browser",
      "mcp",
      "--http-port",
      "8931",
      "--host",
      "127.0.0.1",
      "--allowed-hosts",
      "localhost,127.0.0.1",
      "--image-responses",
      "omit",
      "--port",
      "9222",
    ]);
    assert.equal(parsed.command, "mcp");
    assert.equal(parsed.flags.httpPort, 8931);
    assert.equal(parsed.flags.host, "127.0.0.1");
    assert.equal(parsed.flags.allowedHosts, "localhost,127.0.0.1");
    assert.equal(parsed.flags.imageResponses, "omit");
    assert.equal(parsed.flags.port, 9222);

    assert.equal(parseImageResponseMode(undefined), "allow");
    assert.equal(parseImageResponseMode("ALLOW"), "allow");
    assert.equal(parseImageResponseMode("omit"), "omit");
    assert.equal(parseImageResponseMode("only"), "only");
    assert.throws(() => parseImageResponseMode("bogus"), /Invalid --image-responses value/);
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

  it("exposes the wait tool in the observe group and respects --group filtering", () => {
    const allTools = getMcpTools();
    assert.equal(allTools.length, COMMANDS.length + 1);
    assert.ok(allTools.some((t) => t.name === "wait"));

    const observeTools = getMcpTools("observe");
    assert.ok(observeTools.some((t) => t.name === "wait"));

    const navSiteTools = getMcpTools("navigate,site");
    assert.equal(navSiteTools.some((t) => t.name === "wait"), false);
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

    const screenshotOmitReq = buildRequestFromMcpArgs(
      screenshotCmd,
      { tab: "8c08", format: "jpeg" },
      { imageResponses: "omit" },
    );
    assert.deepEqual(screenshotOmitReq, {
      method: "screenshot",
      tabId: "8c08",
      format: "jpeg",
      includeBase64: false,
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

  it("supports JPEG and WebP screenshot data URLs and --image-responses (allow, omit, only)", () => {
    const fakeBase64 = "/9j/4AAQSkZJRgABAQAAAQABAAD/";

    for (const [format, mimeType] of [
      ["png", "image/png"],
      ["jpeg", "image/jpeg"],
      ["webp", "image/webp"],
    ] as const) {
      const response: Response = {
        result: {
          tab: "8c08",
          format,
          dataUrl: `data:${mimeType};base64,${fakeBase64}`,
        },
      };

      const allow = formatMcpToolResult("screenshot", response, { imageResponses: "allow" });
      assert.equal(allow.content.length, 2);
      assert.deepEqual(allow.content[0], {
        type: "image",
        data: fakeBase64,
        mimeType,
      });
      assert.equal(allow.content[1].type, "text");
      assert.deepEqual(JSON.parse((allow.content[1] as { text: string }).text), {
        tab: "8c08",
        format,
      });

      const only = formatMcpToolResult("screenshot", response, { imageResponses: "only" });
      assert.equal(only.content.length, 1);
      assert.deepEqual(only.content[0], {
        type: "image",
        data: fakeBase64,
        mimeType,
      });

      const omit = formatMcpToolResult("screenshot", response, { imageResponses: "omit" });
      assert.equal(omit.content.length, 1);
      assert.equal(omit.content[0].type, "text");
      const parsedMeta = JSON.parse((omit.content[0] as { text: string }).text) as Record<string, unknown>;
      assert.equal("dataUrl" in parsedMeta, false);
      assert.equal(parsedMeta.tab, "8c08");
      assert.equal(parsedMeta.format, format);
    }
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
      const expectedTools = getMcpTools("navigate,observe");
      assert.deepEqual(
        listedTools.map((t) => t.name),
        expectedTools.map((t) => t.name),
      );
      for (let i = 0; i < expectedTools.length; i++) {
        assert.deepEqual(listedTools[i].inputSchema, expectedTools[i].inputSchema);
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
            getMcpTools("navigate,site").map((t) => t.name),
          );
        } else {
          assert.equal(tools.length, COMMANDS.length + 1);
          assert.ok(tools.some((t) => t.name === MCP_WAIT_TOOL.name));
        }
      }
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});

describe("MCP wait tool", () => {
  it("validates mutually exclusive conditions, state constraints, and required tab", () => {
    assert.throws(() => resolveMcpWaitArgs({}), /requires exactly one condition/);
    assert.throws(
      () => resolveMcpWaitArgs({ selector: "#app", text: "Ready", tab: "t1" }),
      /mutually exclusive/,
    );
    assert.throws(
      () => resolveMcpWaitArgs({ text: "Ready", textGone: "Loading", tab: "t1" }),
      /mutually exclusive/,
    );
    assert.throws(
      () => resolveMcpWaitArgs({ text: "Ready", state: "visible", tab: "t1" }),
      /only be used together with selector/,
    );
    assert.throws(
      () => resolveMcpWaitArgs({ selector: "#app", state: "bogus", tab: "t1" }),
      /Invalid state value/,
    );
    assert.throws(
      () => resolveMcpWaitArgs({ load: "invalid", tab: "t1" }),
      /Invalid load value/,
    );
    assert.throws(
      () => resolveMcpWaitArgs({ selector: "#app" }),
      /Missing required parameter: tab/,
    );
    assert.throws(
      () => resolveMcpWaitArgs({ ms: -1 }),
      /non-negative integer/,
    );
  });

  it("supports selector, text, textGone, url, load, fn, and ms modes over eval/network", async () => {
    const calls: Request[] = [];
    let pollCount = 0;
    const send = async (req: Request): Promise<Response> => {
      calls.push(req);
      if (req.method === "network") {
        return { result: { pendingRequests: 0 } };
      }
      pollCount += 1;
      return { result: { result: true } };
    };

    // ms mode does not contact daemon
    const msRes = await executeMcpWaitTool({ ms: 0 }, send);
    assert.equal(msRes.isError, undefined);
    const msPayload = JSON.parse((msRes.content[0] as { text: string }).text) as Record<string, unknown>;
    assert.equal(msPayload.matched, true);
    assert.equal(msPayload.mode, "ms");
    assert.equal(calls.length, 0);

    // selector mode
    const selRes = await executeMcpWaitTool(
      { tab: "t1", selector: ".ready", state: "attached", timeoutMs: 1000 },
      send,
    );
    assert.equal(selRes.isError, undefined);
    assert.equal(calls.at(-1)?.method, "eval");
    assert.match(String(calls.at(-1)?.script), /querySelector\("\.ready"\) !== null/);

    // text mode
    const textRes = await executeMcpWaitTool(
      { tab: "t1", text: "Welcome", timeoutMs: 1000 },
      send,
    );
    assert.equal(textRes.isError, undefined);
    assert.match(String(calls.at(-1)?.script), /innerText\.includes\("Welcome"\)/);

    // textGone mode
    const goneRes = await executeMcpWaitTool(
      { tab: "t1", textGone: "Loading...", timeoutMs: 1000 },
      send,
    );
    assert.equal(goneRes.isError, undefined);
    assert.match(String(calls.at(-1)?.script), /!Boolean\(.*innerText\.includes\("Loading\.\.\."\)/);

    // url glob mode
    const urlRes = await executeMcpWaitTool(
      { tab: "t1", url: "https://example.com/dashboard/*", timeoutMs: 1000 },
      send,
    );
    assert.equal(urlRes.isError, undefined);
    assert.match(String(calls.at(-1)?.script), /window\.location\.href/);

    // load: domcontentloaded
    const loadRes = await executeMcpWaitTool(
      { tab: "t1", load: "domcontentloaded", timeoutMs: 1000 },
      send,
    );
    assert.equal(loadRes.isError, undefined);
    assert.match(String(calls.at(-1)?.script), /document\.readyState/);

    // load: networkidle
    const idleRes = await executeMcpWaitTool(
      { tab: "t1", load: "networkidle", timeoutMs: 2000 },
      send,
    );
    assert.equal(idleRes.isError, undefined);
    assert.ok(calls.some((c) => c.method === "network" && c.action === "requests"));

    // fn mode
    const fnRes = await executeMcpWaitTool(
      { tab: "t1", fn: "window.__ready === true", timeoutMs: 1000 },
      send,
    );
    assert.equal(fnRes.isError, undefined);
    assert.match(String(calls.at(-1)?.script), /window\.__ready === true/);
    assert.ok(pollCount >= 6);
  });

  it("returns isError: true on timeout and invalid mutually exclusive arguments via MCP protocol", async () => {
    const neverReadySend = async (): Promise<Response> => ({ result: { result: false } });
    const { responses } = await runInProcessMcpSession(
      [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "wait-test", version: "1.0.0" },
          },
        },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "wait",
            arguments: { tab: "t1", text: "NeverAppears", timeoutMs: 80 },
          },
        },
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "wait",
            arguments: { tab: "t1", selector: "#a", text: "b" },
          },
        },
      ],
      { send: neverReadySend },
    );

    const byId = new Map(responses.map((r) => [r.id, r]));
    const timeoutRes = byId.get(2)?.result as { isError?: boolean; content: Array<{ text?: string }> };
    assert.equal(timeoutRes.isError, true);
    assert.match(timeoutRes.content[0].text ?? "", /Timed out/);

    const conflictRes = byId.get(3)?.result as { isError?: boolean; content: Array<{ text?: string }> };
    assert.equal(conflictRes.isError, true);
    assert.match(conflictRes.content[0].text ?? "", /mutually exclusive/);
  });
});

describe("MCP HTTP Host-header allowlist", () => {
  it("defaults to loopback hosts and requires explicit --host and --allowed-hosts for non-loopback hosts", () => {
    assert.equal(isLoopbackHost("127.0.0.1"), true);
    assert.equal(isLoopbackHost("localhost"), true);
    assert.equal(isLoopbackHost("::1"), true);
    assert.equal(isLoopbackHost("[::1]"), true);
    assert.equal(isLoopbackHost("0.0.0.0"), false);
    assert.equal(isLoopbackHost("example.com"), false);

    const defaults = resolveAllowedHosts("127.0.0.1", undefined, false);
    assert.deepEqual(defaults, ["127.0.0.1", "localhost", "::1"]);

    assert.equal(isHostHeaderAllowed("127.0.0.1:8931", defaults), true);
    assert.equal(isHostHeaderAllowed("localhost:8931", defaults), true);
    assert.equal(isHostHeaderAllowed("[::1]:8931", defaults), true);
    assert.equal(isHostHeaderAllowed("evil.example.com:8931", defaults), false);
    assert.equal(isHostHeaderAllowed(undefined, defaults), false);
    assert.equal(isHostHeaderAllowed("", defaults), false);

    // Non-loopback --host without --allowed-hosts must fail
    assert.throws(
      () => resolveAllowedHosts("0.0.0.0", undefined, true),
      /requires explicit --allowed-hosts/,
    );

    // Non-loopback --allowed-hosts without explicit --host must fail
    assert.throws(
      () => resolveAllowedHosts("127.0.0.1", "mcp.example.com", false),
      /requires explicit --host/,
    );
    assert.throws(
      () => resolveAllowedHosts("127.0.0.1", "*", false),
      /requires explicit --host/,
    );

    // Explicit --host + explicit --allowed-hosts permits configured non-loopback hosts
    const custom = resolveAllowedHosts("0.0.0.0", "mcp.example.com,localhost:8931", true);
    assert.equal(isHostHeaderAllowed("mcp.example.com:8931", custom), true);
    assert.equal(isHostHeaderAllowed("localhost:8931", custom), true);
    assert.equal(isHostHeaderAllowed("localhost:9999", custom), false);
    assert.equal(isHostHeaderAllowed("other.example.com", custom), false);
  });
});

describe("MCP Streamable HTTP transport (/mcp)", () => {
  function rawHttpRequest(options: {
    port: number;
    path: string;
    method: string;
    headers?: Record<string, string>;
    body?: string;
  }): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: options.port,
          path: options.path,
          method: options.method,
          headers: options.headers,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            resolve({
              statusCode: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks).toString("utf8"),
            });
          });
        },
      );
      req.on("error", reject);
      if (options.body !== undefined) {
        req.write(options.body);
      }
      req.end();
    });
  }

  function parseSseOrJsonRpc(body: string): JsonRpcResponse {
    const trimmed = body.trim();
    if (trimmed.startsWith("{")) {
      return JSON.parse(trimmed) as JsonRpcResponse;
    }
    const dataLine = trimmed
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.startsWith("data:"));
    assert.ok(dataLine, `Expected JSON or SSE data frame, got: ${body}`);
    return JSON.parse(dataLine.slice("data:".length).trim()) as JsonRpcResponse;
  }

  it("serves /mcp, enforces Host allowlist (403), supports concurrent sessions, multi-format screenshots, wait, and clean teardown", async () => {
    const fakeJpegBase64 = "/9j/4AAQSkZJRgABAQAAAQABAAD/";
    const receivedRequests: Request[] = [];

    const send = async (req: Request): Promise<Response> => {
      receivedRequests.push(req);
      if (req.method === "screenshot") {
        const fmt = req.format ?? "png";
        const mime = fmt === "jpeg" ? "image/jpeg" : fmt === "webp" ? "image/webp" : "image/png";
        return {
          result: {
            tab: "8c08",
            format: fmt,
            ...(req.includeBase64 === false
              ? {}
              : { dataUrl: `data:${mime};base64,${fakeJpegBase64}` }),
          },
        };
      }
      if (req.method === "eval") {
        return { result: { result: true } };
      }
      return { result: { tab: "8c08", url: "https://example.com" } };
    };

    const server = await startMcpHttpServer({
      httpPort: 0,
      host: "127.0.0.1",
      allowedHosts: "127.0.0.1,localhost",
      groups: "navigate,observe",
      send,
    });

    try {
      // 1. Disallowed Host header -> 403 Forbidden
      const badHost = await rawHttpRequest({
        port: server.port,
        path: "/mcp",
        method: "POST",
        headers: {
          Host: "evil.attacker.test",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      assert.equal(badHost.statusCode, 403);

      // 2. Unknown path -> 404 Not Found
      const badPath = await rawHttpRequest({
        port: server.port,
        path: "/other",
        method: "GET",
        headers: { Host: `127.0.0.1:${server.port}` },
      });
      assert.equal(badPath.statusCode, 404);

      // 3. Unsupported method -> 405 Method Not Allowed
      const badMethod = await rawHttpRequest({
        port: server.port,
        path: "/mcp",
        method: "PUT",
        headers: { Host: `127.0.0.1:${server.port}` },
      });
      assert.equal(badMethod.statusCode, 405);

      // 4. Non-initialize request without session ID -> 400
      const missingSession = await rawHttpRequest({
        port: server.port,
        path: "/mcp",
        method: "POST",
        headers: {
          Host: `127.0.0.1:${server.port}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/list" }),
      });
      assert.equal(missingSession.statusCode, 400);

      // 5. Unknown session ID -> 404
      const unknownSession = await rawHttpRequest({
        port: server.port,
        path: "/mcp",
        method: "POST",
        headers: {
          Host: `127.0.0.1:${server.port}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "mcp-session-id": "does-not-exist",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/list" }),
      });
      assert.equal(unknownSession.statusCode, 404);

      // 6. Initialize two concurrent sessions
      const initPayload = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "http-test-client", version: "1.0.0" },
        },
      });

      const [initA, initB] = await Promise.all([
        rawHttpRequest({
          port: server.port,
          path: "/mcp",
          method: "POST",
          headers: {
            Host: `localhost:${server.port}`,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
          body: initPayload,
        }),
        rawHttpRequest({
          port: server.port,
          path: "/mcp",
          method: "POST",
          headers: {
            Host: `127.0.0.1:${server.port}`,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
          body: initPayload,
        }),
      ]);

      assert.equal(initA.statusCode, 200);
      assert.equal(initB.statusCode, 200);
      const sessionA = initA.headers["mcp-session-id"] as string;
      const sessionB = initB.headers["mcp-session-id"] as string;
      assert.ok(sessionA && sessionB && sessionA !== sessionB);
      assert.equal(server.getActiveSessionCount(), 2);

      // 7. Concurrent tools/list & tools/call across both sessions
      const [listA, shotB, waitA] = await Promise.all([
        rawHttpRequest({
          port: server.port,
          path: "/mcp",
          method: "POST",
          headers: {
            Host: `localhost:${server.port}`,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "mcp-session-id": sessionA,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
        }),
        rawHttpRequest({
          port: server.port,
          path: "/mcp",
          method: "POST",
          headers: {
            Host: `127.0.0.1:${server.port}`,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "mcp-session-id": sessionB,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "screenshot", arguments: { tab: "8c08", format: "jpeg" } },
          }),
        }),
        rawHttpRequest({
          port: server.port,
          path: "/mcp",
          method: "POST",
          headers: {
            Host: `localhost:${server.port}`,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "mcp-session-id": sessionA,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "wait", arguments: { tab: "8c08", text: "Hello", timeoutMs: 1000 } },
          }),
        }),
      ]);

      assert.equal(listA.statusCode, 200);
      const listRpc = parseSseOrJsonRpc(listA.body);
      const toolNames = ((listRpc.result?.tools ?? []) as Array<{ name: string }>).map((t) => t.name);
      assert.ok(toolNames.includes("wait"));
      assert.ok(toolNames.includes("screenshot"));

      assert.equal(shotB.statusCode, 200);
      const shotRpc = parseSseOrJsonRpc(shotB.body);
      const shotContent = (shotRpc.result?.content ?? []) as Array<{
        type: string;
        mimeType?: string;
        data?: string;
      }>;
      assert.equal(shotContent[0].type, "image");
      assert.equal(shotContent[0].mimeType, "image/jpeg");
      assert.equal(shotContent[0].data, fakeJpegBase64);

      assert.equal(waitA.statusCode, 200);
      const waitRpc = parseSseOrJsonRpc(waitA.body);
      assert.equal(waitRpc.result?.isError, undefined);

      // 8. Teardown session A via DELETE /mcp
      const delA = await rawHttpRequest({
        port: server.port,
        path: "/mcp",
        method: "DELETE",
        headers: {
          Host: `localhost:${server.port}`,
          "mcp-session-id": sessionA,
        },
      });
      assert.equal(delA.statusCode, 200);
      assert.equal(server.getActiveSessionCount(), 1);

      // Closed session A now returns 404
      const afterDel = await rawHttpRequest({
        port: server.port,
        path: "/mcp",
        method: "POST",
        headers: {
          Host: `localhost:${server.port}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "mcp-session-id": sessionA,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list" }),
      });
      assert.equal(afterDel.statusCode, 404);
      assert.ok(receivedRequests.some((r) => r.method === "screenshot"));
    } finally {
      await server.close();
      assert.equal(server.getActiveSessionCount(), 0);
    }
  });

  it("enforces --image-responses omit and only end-to-end over Streamable HTTP", async () => {
    const fakeWebpBase64 = "UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=";
    const seenRequests: Request[] = [];

    const send = async (req: Request): Promise<Response> => {
      seenRequests.push(req);
      return {
        result: {
          tab: "8c08",
          format: "webp",
          ...(req.includeBase64 === false
            ? {}
            : { dataUrl: `data:image/webp;base64,${fakeWebpBase64}` }),
        },
      };
    };

    for (const mode of ["omit", "only"] as const) {
      seenRequests.length = 0;
      const server = await startMcpHttpServer({
        httpPort: 0,
        imageResponses: mode,
        send,
      });

      try {
        const initRes = await rawHttpRequest({
          port: server.port,
          path: "/mcp",
          method: "POST",
          headers: {
            Host: `127.0.0.1:${server.port}`,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2024-11-05",
              capabilities: {},
              clientInfo: { name: "img-test", version: "1.0.0" },
            },
          }),
        });
        assert.equal(initRes.statusCode, 200);
        const sessionId = initRes.headers["mcp-session-id"] as string;

        const callRes = await rawHttpRequest({
          port: server.port,
          path: "/mcp",
          method: "POST",
          headers: {
            Host: `127.0.0.1:${server.port}`,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "mcp-session-id": sessionId,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "screenshot", arguments: { tab: "8c08", format: "webp" } },
          }),
        });
        assert.equal(callRes.statusCode, 200);
        const rpc = parseSseOrJsonRpc(callRes.body);
        const content = (rpc.result?.content ?? []) as Array<{
          type: string;
          mimeType?: string;
          data?: string;
          text?: string;
        }>;

        if (mode === "omit") {
          assert.equal(seenRequests[0].includeBase64, false);
          assert.equal(content.length, 1);
          assert.equal(content[0].type, "text");
          assert.equal(JSON.parse(content[0].text ?? "{}").format, "webp");
        } else {
          assert.equal(seenRequests[0].includeBase64, true);
          assert.equal(content.length, 1);
          assert.deepEqual(content[0], {
            type: "image",
            data: fakeWebpBase64,
            mimeType: "image/webp",
          });
        }
      } finally {
        await server.close();
      }
    }
  });

  it("shuts down bundled dist/cli.js HTTP server cleanly on SIGTERM", async () => {
    const child = spawn(process.execPath, [CLI_ENTRY_PATH, "mcp", "--http-port", "0"], {
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stderr = "";
    const listeningUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`Timed out waiting for MCP HTTP server startup. stderr: ${stderr}`));
      }, 10000);

      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
        const match = /http:\/\/127\.0\.0\.1:(\d+)\/mcp/.exec(stderr);
        if (match) {
          clearTimeout(timer);
          resolve(match[0]);
        }
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`MCP HTTP server exited early with code ${code}. stderr: ${stderr}`));
      });
    });

    const port = Number(new URL(listeningUrl).port);
    const badHost = await rawHttpRequest({
      port,
      path: "/mcp",
      method: "POST",
      headers: { Host: "evil.test", "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(badHost.statusCode, 403);

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("Timed out waiting for SIGTERM graceful shutdown"));
      }, 5000);
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
      child.kill("SIGTERM");
    });

    assert.equal(exitCode, 0);
  });
});
