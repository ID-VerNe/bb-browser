/**
 * Unit tests for daemon `POST /batch` endpoint.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { request, type IncomingMessage } from "node:http";
import type { BatchResponse } from "@bb-browser/shared";
import {
  HttpServer,
  MAX_BATCH_STEPS,
  MAX_COMMAND_BODY_BYTES,
} from "../http-server.js";
import type { CdpConnection, CdpTargetInfo } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";

interface HttpResult {
  status: number;
  body: any;
  raw: string;
}

class BatchFakeCdp {
  readonly tabManager = new TabStateManager();
  connected = true;
  waitForCommandWindowCalls = 0;
  connectOnWait = false;
  currentTargetId: string | undefined;
  targets: CdpTargetInfo[] = [];
  nextTargetNum = 1;
  pageCommands: Array<{ targetId: string; method: string; params: Record<string, unknown> }> = [];
  evalDelayMs = 0;

  async waitForCommandWindow(): Promise<void> {
    this.waitForCommandWindowCalls++;
    if (this.connectOnWait) {
      this.connected = true;
      return;
    }
    throw new Error("CDP unavailable");
  }

  describeUnavailable() {
    return {
      context: "127.0.0.1:9222",
      hint: "Start Chrome",
      connectionState: "disconnected",
      chromeState: "not_running",
      launchCommand: "google-chrome --remote-debugging-port=9222",
    };
  }

  async getTargets(): Promise<CdpTargetInfo[]> {
    return [...this.targets];
  }

  async attachAndEnable(targetId: string): Promise<string> {
    this.tabManager.addTab(targetId);
    return `session-${targetId}`;
  }

  async ensurePageTarget(tabRef?: string | number, sessionName?: string): Promise<CdpTargetInfo> {
    const scoped = sessionName
      ? this.targets.filter((t) => this.resolveTargetSession(t) === sessionName)
      : this.targets.filter((t) => this.resolveTargetSession(t) === undefined);
    let target: CdpTargetInfo | undefined;
    if (typeof tabRef === "string") {
      const resolved = this.tabManager.resolveShortId(tabRef);
      target = scoped.find((t) => t.id === resolved || t.id === tabRef);
    } else if (this.currentTargetId) {
      target = scoped.find((t) => t.id === this.currentTargetId);
    }
    if (!target) {
      throw new Error(`Tab not found: ${String(tabRef)}`);
    }
    this.currentTargetId = target.id;
    this.tabManager.addTab(target.id);
    return target;
  }

  resolveTargetSession(target: CdpTargetInfo): string | undefined {
    const mapped = this.tabManager.getSessionForTarget(target.id);
    if (mapped) return mapped;
    if (target.browserContextId) {
      const byCtx = this.tabManager.getSessionByContextId(target.browserContextId);
      if (byCtx) {
        this.tabManager.assignTargetToSession(target.id, byCtx.name);
        return byCtx.name;
      }
    }
    return undefined;
  }

  async ensureSessionContext(sessionName: string) {
    const existing = this.tabManager.getSession(sessionName);
    if (existing) return existing;
    return this.tabManager.registerSession(sessionName, `ctx-${sessionName}`);
  }

  async closeSession(sessionName: string): Promise<number> {
    const before = this.targets.length;
    this.targets = this.targets.filter((t) => this.resolveTargetSession(t) !== sessionName);
    this.tabManager.removeSession(sessionName);
    return before - this.targets.length;
  }

  async closeAllSessions(): Promise<number> {
    let total = 0;
    for (const s of [...this.tabManager.allSessions()]) {
      total += await this.closeSession(s.name);
    }
    return total;
  }

  async detachTarget(targetId: string): Promise<void> {
    this.tabManager.removeTab(targetId);
  }

  async browserCommand<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    if (method === "Target.createTarget") {
      const suffix = String(1000 + this.nextTargetNum++).slice(-4);
      const id = `TARGET0000000000000000000000${suffix}`;
      const browserContextId = typeof params.browserContextId === "string" ? params.browserContextId : undefined;
      this.targets.push({
        id,
        type: "page",
        title: "",
        url: String(params.url ?? "about:blank"),
        ...(browserContextId ? { browserContextId } : {}),
      });
      return { targetId: id } as T;
    }
    if (method === "Target.closeTarget" && typeof params.targetId === "string") {
      this.targets = this.targets.filter((t) => t.id !== params.targetId);
      if (this.currentTargetId === params.targetId) {
        this.currentTargetId = undefined;
      }
      this.tabManager.removeTab(params.targetId);
      return { success: true } as T;
    }
    return {} as T;
  }

  async pageCommand<T = unknown>(
    targetId: string,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    this.pageCommands.push({ targetId, method, params });
    if (method === "Page.navigate" && typeof params.url === "string") {
      const t = this.targets.find((item) => item.id === targetId);
      if (t) t.url = params.url;
    }
    return {} as T;
  }

  async evaluate<T = unknown>(targetId: string, expression: string): Promise<T> {
    if (this.evalDelayMs > 0) {
      await new Promise((r) => setTimeout(r, this.evalDelayMs));
    }
    const target = this.targets.find((t) => t.id === targetId);
    if (expression === "location.href") return target?.url as T;
    if (expression === "document.title") return target?.title as T;
    if (expression === "__fail__") throw new Error("Simulated eval failure");
    return `eval:${targetId.slice(-4)}:${expression}` as T;
  }

  async evaluateJsonSafe<T = unknown>(targetId: string, expression: string): Promise<T> {
    return this.evaluate(targetId, expression);
  }
}

function readResponse(res: IncomingMessage): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    res.on("data", (chunk: Buffer) => chunks.push(chunk));
    res.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf-8");
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        body = undefined;
      }
      resolve({ status: res.statusCode ?? 0, body, raw });
    });
    res.on("error", reject);
  });
}

function postJson(
  port: number,
  path: string,
  payload: unknown,
  headers: Record<string, string> = {},
): Promise<HttpResult> {
  const rawBody = typeof payload === "string" ? payload : JSON.stringify(payload);
  const body = Buffer.from(rawBody, "utf-8");
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        method: "POST",
        path,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(body.length),
          ...headers,
        },
      },
      (res) => {
        readResponse(res).then(resolve, reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

async function withServer(
  cdp: BatchFakeCdp,
  fn: (port: number) => Promise<void>,
  token?: string,
): Promise<void> {
  const server = new HttpServer({
    host: "127.0.0.1",
    port: 0,
    token,
    cdp: cdp as unknown as CdpConnection,
    portFallback: false,
  });
  await server.start();
  try {
    await fn(server.boundPort);
  } finally {
    await server.stop();
  }
}

describe("POST /batch", () => {
  it("executes steps sequentially after a single CDP readiness check and propagates open tabId", async () => {
    const cdp = new BatchFakeCdp();
    cdp.connected = false;
    cdp.connectOnWait = true;

    await withServer(cdp, async (port) => {
      const res = await postJson(port, "/batch", {
        commands: [
          { method: "open" },
          { method: "goto", url: "https://example.com" },
          { method: "eval", script: "1+1" },
        ],
      });

      assert.equal(res.status, 200);
      const body = res.body as BatchResponse;
      assert.equal(body.ok, true);
      assert.equal(body.total, 3);
      assert.equal(body.succeeded, 3);
      assert.equal(body.failed, 0);
      assert.equal(body.results.length, 3);
      assert.equal(cdp.waitForCommandWindowCalls, 1);

      const openedTab = body.results[0].result?.tab;
      assert.equal(openedTab, "1001");
      assert.equal(body.results[0].result?.url, "about:blank");
      assert.equal(body.results[1].result?.tab, "1001");
      assert.equal(body.results[1].result?.url, "https://example.com");
      assert.equal(body.results[2].result?.tab, "1001");
      assert.equal(body.results[2].result?.result, "eval:1001:1+1");
    });
  });

  it("does not overwrite explicit tabId and allows a second open to create a new tab", async () => {
    const cdp = new BatchFakeCdp();

    await withServer(cdp, async (port) => {
      const res = await postJson(port, "/batch", {
        commands: [
          { method: "open" },
          { method: "open" },
          { method: "eval", script: "on-second" },
          { method: "eval", script: "on-first", tabId: "1001" },
        ],
      });

      assert.equal(res.status, 200);
      const body = res.body as BatchResponse;
      assert.equal(body.ok, true);
      assert.equal(body.results[0].result?.tab, "1001");
      assert.equal(body.results[1].result?.tab, "1002");
      assert.equal(body.results[2].result?.tab, "1002");
      assert.equal(body.results[3].result?.tab, "1001");
    });
  });

  it("halts on first error by default and runs all steps when continueOnError is true", async () => {
    const cdp = new BatchFakeCdp();

    await withServer(cdp, async (port) => {
      const stopRes = await postJson(port, "/batch", {
        commands: [
          { method: "open" },
          { method: "eval", script: "__fail__" },
          { method: "eval", script: "after-fail" },
        ],
      });

      assert.equal(stopRes.status, 200);
      const stopBody = stopRes.body as BatchResponse;
      assert.equal(stopBody.ok, false);
      assert.equal(stopBody.total, 3);
      assert.equal(stopBody.succeeded, 1);
      assert.equal(stopBody.failed, 1);
      assert.equal(stopBody.stoppedEarly, true);
      assert.equal(stopBody.results.length, 2);
      assert.equal(stopBody.results[0].ok, true);
      assert.equal(stopBody.results[1].ok, false);
      assert.match(stopBody.results[1].error?.message ?? "", /Simulated eval failure/);

      const contRes = await postJson(port, "/batch", {
        continueOnError: true,
        commands: [
          { method: "open" },
          { method: "eval", script: "__fail__" },
          { method: "eval", script: "after-fail" },
        ],
      });

      assert.equal(contRes.status, 200);
      const contBody = contRes.body as BatchResponse;
      assert.equal(contBody.ok, false);
      assert.equal(contBody.total, 3);
      assert.equal(contBody.succeeded, 2);
      assert.equal(contBody.failed, 1);
      assert.equal(contBody.stoppedEarly, undefined);
      assert.equal(contBody.results.length, 3);
      assert.equal(contBody.results[2].ok, true);
    });
  });

  it("rejects invalid payloads, nested batch, daemon/shutdown commands, and excessive steps with 400", async () => {
    const cdp = new BatchFakeCdp();

    await withServer(cdp, async (port) => {
      const invalidCases: Array<{ payload: unknown; expected: RegExp }> = [
        { payload: "{broken", expected: /Invalid JSON/ },
        { payload: [], expected: /JSON object/ },
        { payload: { commands: [] }, expected: /non-empty array/ },
        { payload: { commands: "not-array" }, expected: /non-empty array/ },
        { payload: { commands: [null] }, expected: /JSON object/ },
        { payload: { commands: [{}] }, expected: /valid 'method'/ },
        { payload: { commands: [{ method: "batch" }] }, expected: /not allowed inside a batch/ },
        { payload: { commands: [{ method: "daemon" }] }, expected: /not allowed inside a batch/ },
        { payload: { commands: [{ method: "shutdown" }] }, expected: /not allowed inside a batch/ },
        { payload: { commands: [{ method: "open" }], continueOnError: "yes" }, expected: /boolean/ },
        { payload: { commands: [{ method: "open" }], timeoutMs: -1 }, expected: /safe integer/ },
        {
          payload: { commands: [{ method: "eval", script: "1", timeoutMs: -5 }] },
          expected: /--timeout/,
        },
        {
          payload: {
            commands: Array.from({ length: MAX_BATCH_STEPS + 1 }, () => ({ method: "tab_list" })),
          },
          expected: /maximum/,
        },
      ];

      for (const tc of invalidCases) {
        const res = await postJson(port, "/batch", tc.payload);
        assert.equal(res.status, 400, `Expected 400 for ${JSON.stringify(tc.payload)}`);
        assert.match(res.body?.error?.message ?? "", tc.expected);
      }
    });
  });

  it("rejects oversized batch body with 413 and unauthorized requests with 401", async () => {
    const cdp = new BatchFakeCdp();

    await withServer(
      cdp,
      async (port) => {
        const unauth = await postJson(port, "/batch", { commands: [{ method: "tab_list" }] });
        assert.equal(unauth.status, 401);

        const oversized = JSON.stringify({
          commands: [{ method: "eval", script: "x".repeat(MAX_COMMAND_BODY_BYTES + 1024) }],
        });
        const tooLarge = await postJson(port, "/batch", oversized, {
          Authorization: "Bearer secret-token",
        });
        assert.equal(tooLarge.status, 413);
        assert.match(tooLarge.body?.error?.message ?? "", /too large/i);
      },
      "secret-token",
    );
  });

  it("enforces guardNavigationUrl inside batch steps and total batch deadline", async () => {
    const cdp = new BatchFakeCdp();
    cdp.evalDelayMs = 60;

    await withServer(cdp, async (port) => {
      const blockedNav = await postJson(port, "/batch", {
        commands: [{ method: "open", url: "javascript:alert(1)" }],
      });
      assert.equal(blockedNav.status, 200);
      assert.equal(blockedNav.body.ok, false);
      assert.equal(blockedNav.body.results[0].ok, false);

      const timedOut = await postJson(port, "/batch", {
        timeoutMs: 30,
        commands: [
          { method: "open" },
          { method: "eval", script: "slow-1" },
          { method: "eval", script: "slow-2" },
        ],
      });
      assert.equal(timedOut.status, 200);
      const body = timedOut.body as BatchResponse;
      assert.equal(body.ok, false);
      assert.equal(body.stoppedEarly, true);
      assert.match(body.error?.message ?? "", /Batch timed out/);
      assert.ok(body.results.length <= 2);
    });
  });

  it("keeps POST /command unchanged and backward compatible", async () => {
    const cdp = new BatchFakeCdp();

    await withServer(cdp, async (port) => {
      const res = await postJson(port, "/command", { method: "open" });
      assert.equal(res.status, 200);
      assert.equal(res.body.error, undefined);
      assert.equal(res.body.result?.url, "about:blank");
      assert.equal(res.body.result?.tab, "1001");
    });
  });

  it("isolates propagated tabs per session and updates/clears on tab_select, close, and session_close", async () => {
    const cdp = new BatchFakeCdp();

    await withServer(cdp, async (port) => {
      const res = await postJson(port, "/batch", {
        commands: [
          { method: "open", session: "alpha" },
          { method: "open", session: "beta" },
          { method: "eval", script: "in-alpha", session: "alpha" },
          { method: "eval", script: "in-beta", session: "beta" },
          { method: "tab_new", session: "alpha" },
          { method: "eval", script: "alpha-tab2", session: "alpha" },
          { method: "tab_select", tabId: "1001", session: "alpha" },
          { method: "eval", script: "alpha-back-to-tab1", session: "alpha" },
          { method: "close", session: "beta" },
        ],
      });

      assert.equal(res.status, 200);
      const body = res.body as BatchResponse;
      assert.equal(body.ok, true, JSON.stringify(body));
      assert.equal(body.results[0].result?.tab, "1001");
      assert.equal(body.results[1].result?.tab, "1002");
      assert.equal(body.results[2].result?.result, "eval:1001:in-alpha");
      assert.equal(body.results[3].result?.result, "eval:1002:in-beta");
      assert.equal(body.results[4].result?.tab, "1003");
      assert.equal(body.results[5].result?.result, "eval:1003:alpha-tab2");
      assert.equal(body.results[6].result?.tab, "1001");
      assert.equal(body.results[7].result?.result, "eval:1001:alpha-back-to-tab1");
      assert.equal(body.results[8].ok, true);
    });
  });

  it("clears propagated tab on close so a following eval fails instead of reusing the closed tabId", async () => {
    const cdp = new BatchFakeCdp();

    await withServer(cdp, async (port) => {
      const res = await postJson(port, "/batch", {
        commands: [
          { method: "open" },
          { method: "close" },
          { method: "eval", script: "after-close" },
        ],
      });

      assert.equal(res.status, 200);
      const body = res.body as BatchResponse;
      assert.equal(body.ok, false);
      assert.equal(body.results[0].ok, true);
      assert.equal(body.results[1].ok, true);
      assert.equal(body.results[2].ok, false);
    });
  });

  it("drains a chunked oversized /batch upload with 413 (no ECONNRESET) and keeps serving", async () => {
    const cdp = new BatchFakeCdp();

    await withServer(cdp, async (port) => {
      const res = await new Promise<HttpResult>((resolve, reject) => {
        const req = request(
          {
            host: "127.0.0.1",
            port,
            path: "/batch",
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Transfer-Encoding": "chunked",
            },
          },
          (incoming: IncomingMessage) => {
            const chunks: Buffer[] = [];
            incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
            incoming.on("end", () => {
              const raw = Buffer.concat(chunks).toString("utf8");
              let parsed: any;
              try {
                parsed = JSON.parse(raw);
              } catch {
                parsed = undefined;
              }
              resolve({ status: incoming.statusCode ?? 0, body: parsed, raw });
            });
          },
        );
        req.on("error", reject);
        req.write('{"commands":[{"method":"eval","script":"');
        const chunk = "a".repeat(64 * 1024);
        const totalChunks = Math.ceil((MAX_COMMAND_BODY_BYTES + 256 * 1024) / chunk.length);
        let i = 0;
        const pump = () => {
          while (i < totalChunks) {
            i++;
            if (!req.write(chunk)) {
              req.once("drain", pump);
              return;
            }
          }
          req.end('"}]}');
        };
        pump();
      });

      assert.equal(res.status, 413);
      assert.match(res.body?.error?.message ?? "", /too large/i);

      const followUp = await postJson(port, "/batch", {
        commands: [{ method: "open" }],
      });
      assert.equal(followUp.status, 200, "server must stay healthy after chunked 413 drain");
    });
  });

  it("returns structured 503 payload fields when CDP is unavailable on /batch", async () => {
    const cdp = new BatchFakeCdp();
    cdp.connected = false;
    cdp.connectOnWait = false;

    await withServer(cdp, async (port) => {
      const res = await postJson(port, "/batch", {
        commands: [{ method: "tab_list" }],
      });

      assert.equal(res.status, 503);
      assert.equal(cdp.waitForCommandWindowCalls, 1);
      assert.equal(
        res.body?.error?.message,
        "Chrome not connected (CDP at 127.0.0.1:9222)\nStart Chrome",
      );
      assert.equal(res.body?.error?.hint, "Start Chrome");
      assert.equal(res.body?.error?.connectionState, "disconnected");
      assert.equal(res.body?.error?.chromeState, "not_running");
      assert.equal(
        res.body?.error?.launchCommand,
        "google-chrome --remote-debugging-port=9222",
      );
    });
  });

  it("runs 400 body and step validation before waitForCommandWindow on /batch", async () => {
    const cdp = new BatchFakeCdp();
    cdp.connected = false;
    cdp.connectOnWait = false;

    await withServer(cdp, async (port) => {
      const invalidBodies = [
        "{bad json",
        "[]",
        { commands: [] },
        { commands: [{ method: "batch" }] },
        { commands: [{ method: "eval", script: "1", timeoutMs: -1 }] },
      ];
      for (const payload of invalidBodies) {
        const res = await postJson(port, "/batch", payload);
        assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(payload)}`);
      }
      assert.equal(
        cdp.waitForCommandWindowCalls,
        0,
        "invalid /batch payloads must fail with 400 before waiting on CDP",
      );
    });
  });
});
