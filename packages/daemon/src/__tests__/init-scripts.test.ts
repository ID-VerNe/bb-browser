import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import type WebSocket from "ws";
import {
  loadInitScriptAsync,
  loadInitScriptSync,
  normalizeInitScriptPath,
  parseInitScriptsEnv,
} from "@bb-browser/shared";
import { parseOptions } from "../index.js";
import { CdpConnection } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";
import { dispatchRequest } from "../command-dispatch.js";
import { HttpServer } from "../http-server.js";

const require = createRequire(import.meta.url);
const { WebSocketServer } = require("ws") as {
  WebSocketServer: new (options: { host: string; port: number }) => {
    address(): { port: number } | string | null;
    on(event: "connection", listener: (ws: WebSocket) => void): void;
    once(event: "listening", listener: () => void): void;
    once(event: "error", listener: (err: Error) => void): void;
    close(cb?: () => void): void;
  };
};

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 1. Env & CLI option parsing + file validation
// ---------------------------------------------------------------------------

describe("init-script env and option parsing", () => {
  it("parses BB_BROWSER_INIT_SCRIPTS delimiters cleanly", () => {
    assert.deepEqual(parseInitScriptsEnv(undefined), []);
    assert.deepEqual(parseInitScriptsEnv("  "), []);
    assert.deepEqual(parseInitScriptsEnv("./a.js, ./b.js"), ["./a.js", "./b.js"]);
    assert.deepEqual(parseInitScriptsEnv("./a.js;./b.js\n./c.js"), ["./a.js", "./b.js", "./c.js"]);
    assert.deepEqual(parseInitScriptsEnv("./a.js:./b.js", "linux"), ["./a.js", "./b.js"]);
    // Windows drive letters must not be split on ':'.
    assert.deepEqual(
      parseInitScriptsEnv("C:\\scripts\\a.js,D:\\scripts\\b.js", "win32"),
      ["C:\\scripts\\a.js", "D:\\scripts\\b.js"],
    );
  });

  it("parses repeatable --init-script flags and falls back to BB_BROWSER_INIT_SCRIPTS", () => {
    const fromFlags = parseOptions(
      ["--init-script", "./first.js", "--init-script", "./second.js"],
      { BB_BROWSER_INIT_SCRIPTS: "./ignored.js" },
    );
    assert.deepEqual(fromFlags.initScripts, [
      normalizeInitScriptPath("./first.js"),
      normalizeInitScriptPath("./second.js"),
    ]);

    const fromEnv = parseOptions([], {
      BB_BROWSER_INIT_SCRIPTS: "./env-a.js, ./env-b.js",
    });
    assert.deepEqual(fromEnv.initScripts, [
      normalizeInitScriptPath("./env-a.js"),
      normalizeInitScriptPath("./env-b.js"),
    ]);

    const empty = parseOptions([], {});
    assert.deepEqual(empty.initScripts, []);
  });

  it("validates local files fail-fast (missing, directory, unreadable, BOM)", async () => {
    const dir = makeTempDir("bb-init-validate-");
    const validFile = path.join(dir, "valid.js");
    writeFileSync(validFile, "\uFEFFwindow.__boot = 1;", "utf8");

    const syncLoaded = loadInitScriptSync(validFile);
    assert.equal(syncLoaded.path, validFile);
    assert.equal(syncLoaded.source, "window.__boot = 1;");

    const asyncLoaded = await loadInitScriptAsync(validFile);
    assert.equal(asyncLoaded.path, validFile);
    assert.equal(asyncLoaded.source, "window.__boot = 1;");

    const missingFile = path.join(dir, "does-not-exist.js");
    assert.throws(() => loadInitScriptSync(missingFile), /not found/i);
    await assert.rejects(() => loadInitScriptAsync(missingFile), /not found/i);

    const subDir = path.join(dir, "subdir");
    mkdirSync(subDir);
    assert.throws(() => loadInitScriptSync(subDir), /directory/i);
    await assert.rejects(() => loadInitScriptAsync(subDir), /directory/i);

    assert.throws(() => loadInitScriptSync("   "), /non-empty/i);
    await assert.rejects(() => loadInitScriptAsync(""), /non-empty/i);

    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const unreadable = path.join(dir, "unreadable.js");
      writeFileSync(unreadable, "window.__nope = true;", "utf8");
      chmodSync(unreadable, 0o000);
      try {
        assert.throws(() => loadInitScriptSync(unreadable), /not readable/i);
        await assert.rejects(() => loadInitScriptAsync(unreadable), /not readable/i);
      } finally {
        chmodSync(unreadable, 0o600);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Mock CDP server for CdpConnection lifecycle & identifier cleanup
// ---------------------------------------------------------------------------

interface RecordedCdpCall {
  sessionId?: string;
  method: string;
  params?: Record<string, unknown>;
}

async function startMockCdpServer(initialTargets: string[] = ["target-1"]) {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve, reject) => {
    wss.once("listening", () => resolve());
    wss.once("error", (err) => reject(err));
  });
  const addr = wss.address() as { port: number };
  const calls: RecordedCdpCall[] = [];
  const sockets: WebSocket[] = [];
  let sessionSeq = 1;
  let scriptIdSeq = 1;
  let targets = [...initialTargets];

  wss.on("connection", (ws) => {
    sockets.push(ws);
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw)) as {
        id: number;
        method: string;
        sessionId?: string;
        params?: Record<string, unknown>;
      };
      calls.push({
        sessionId: msg.sessionId,
        method: msg.method,
        params: msg.params,
      });

      let result: Record<string, unknown> = {};
      if (msg.method === "Target.getTargets") {
        result = {
          targetInfos: targets.map((id) => ({
            targetId: id,
            type: "page",
            title: id,
            url: "https://example.com/",
          })),
        };
      } else if (msg.method === "Target.attachToTarget") {
        result = { sessionId: `session-${sessionSeq++}` };
      } else if (msg.method === "Page.addScriptToEvaluateOnNewDocument") {
        result = { identifier: `cdp-script-${scriptIdSeq++}` };
      } else if (msg.method === "Runtime.evaluate") {
        result = { result: { type: "undefined" } };
      }

      ws.send(
        JSON.stringify({
          id: msg.id,
          ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
          result,
        }),
      );
    });
  });

  return {
    wsUrl: `ws://127.0.0.1:${addr.port}/devtools/browser/mock`,
    calls,
    sockets,
    setTargets(next: string[]) {
      targets = [...next];
    },
    sendEvent(method: string, params: Record<string, unknown>) {
      const latest = sockets[sockets.length - 1];
      if (!latest || latest.readyState !== 1) return;
      latest.send(JSON.stringify({ method, params }));
    },
    closeAllSockets() {
      for (const s of sockets) {
        try {
          s.close();
        } catch {}
      }
    },
    async close() {
      for (const s of sockets) {
        try {
          s.close();
        } catch {}
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}

describe("CdpConnection init-script registry & session lifecycle", () => {
  it("applies startup scripts in order after Page.enable and tracks per-session identifiers", async () => {
    const mock = await startMockCdpServer(["target-1"]);
    const tabManager = new TabStateManager();
    const cdp = new CdpConnection("127.0.0.1", 9222, tabManager, mock.wsUrl, {
      autoReconnect: false,
      initScripts: [
        { path: "/tmp/a.js", source: "window.__order.push('a');" },
        { path: "/tmp/b.js", source: "window.__order.push('b');" },
      ],
    });

    try {
      await cdp.connect();

      const sessionCalls = mock.calls.filter((c) => c.sessionId === "session-1");
      const pageEnableIdx = sessionCalls.findIndex((c) => c.method === "Page.enable");
      const addCalls = sessionCalls
        .map((c, idx) => ({ c, idx }))
        .filter(({ c }) => c.method === "Page.addScriptToEvaluateOnNewDocument");

      assert.ok(pageEnableIdx >= 0, "Page.enable must run during attach");
      assert.equal(addCalls.length, 2);
      assert.ok(addCalls[0].idx > pageEnableIdx, "init scripts must apply after Page.enable");
      assert.equal(addCalls[0].c.params?.source, "window.__order.push('a');");
      assert.equal(addCalls[1].c.params?.source, "window.__order.push('b');");

      const list = cdp.listInitScripts();
      assert.deepEqual(list, [
        { id: "init-1", path: "/tmp/a.js", label: "/tmp/a.js", origin: "startup" },
        { id: "init-2", path: "/tmp/b.js", label: "/tmp/b.js", origin: "startup" },
      ]);
    } finally {
      cdp.disconnect();
      await mock.close();
    }
  });

  it("handles runtime add, remove, clear across sessions without removing HUMAN_CAPTURE_SCRIPT", async () => {
    const mock = await startMockCdpServer(["target-1", "target-2"]);
    const tabManager = new TabStateManager();
    const cdp = new CdpConnection("127.0.0.1", 9222, tabManager, mock.wsUrl, {
      autoReconnect: false,
    });

    try {
      await cdp.connect();
      // Enable human capture on target-1 (uses Page.addScriptToEvaluateOnNewDocument directly).
      await cdp.enableHumanCapture("target-1");
      const humanCaptureAddCount = mock.calls.filter(
        (c) =>
          c.method === "Page.addScriptToEvaluateOnNewDocument" &&
          String(c.params?.source ?? "").includes("__bb_trace_installed"),
      ).length;
      assert.equal(humanCaptureAddCount, 1);

      // Runtime add installs on both attached sessions.
      const added1 = await cdp.addInitScript({
        path: "/tmp/mock1.js",
        source: "window.__m1 = true;",
      });
      const added2 = await cdp.addInitScript({
        path: "/tmp/mock2.js",
        source: "window.__m2 = true;",
      });
      assert.equal(added1.id, "init-1");
      assert.equal(added1.origin, "runtime");
      assert.equal(added2.id, "init-2");

      const mock1Adds = mock.calls.filter(
        (c) =>
          c.method === "Page.addScriptToEvaluateOnNewDocument" &&
          c.params?.source === "window.__m1 = true;",
      );
      assert.equal(mock1Adds.length, 2, "runtime add must apply to all attached sessions");

      // Remove init-1 calls Page.removeScriptToEvaluateOnNewDocument on both sessions.
      const removed = await cdp.removeInitScript("init-1");
      assert.equal(removed, true);
      assert.equal(await cdp.removeInitScript("init-999"), false);

      const removeCallsAfterFirst = mock.calls.filter(
        (c) => c.method === "Page.removeScriptToEvaluateOnNewDocument",
      );
      assert.equal(removeCallsAfterFirst.length, 2);
      // Human capture script identifier was cdp-script-1; user scripts started at cdp-script-2.
      for (const call of removeCallsAfterFirst) {
        assert.notEqual(call.params?.identifier, "cdp-script-1");
      }

      // Clear removes remaining user script (init-2) across both sessions, never cdp-script-1.
      const clearedIds = await cdp.clearInitScripts();
      assert.deepEqual(clearedIds, ["init-2"]);
      assert.deepEqual(cdp.listInitScripts(), []);

      const allRemoves = mock.calls.filter(
        (c) => c.method === "Page.removeScriptToEvaluateOnNewDocument",
      );
      assert.equal(allRemoves.length, 4);
      for (const call of allRemoves) {
        assert.notEqual(
          call.params?.identifier,
          "cdp-script-1",
          "init-script clear must never remove HUMAN_CAPTURE_SCRIPT",
        );
      }
    } finally {
      cdp.disconnect();
      await mock.close();
    }
  });

  it("cleans up per-session identifiers on detach and reapplies scripts on same-tab re-attach and reconnect", async () => {
    const mock = await startMockCdpServer(["target-1"]);
    const tabManager = new TabStateManager();
    const cdp = new CdpConnection("127.0.0.1", 9222, tabManager, mock.wsUrl, {
      autoReconnect: false,
      initScripts: [{ path: "/tmp/persist.js", source: "window.__p = 1;" }],
    });

    try {
      await cdp.connect();
      const idMap = (
        cdp as unknown as { sessionInitScriptIdentifiers: Map<string, Map<string, string>> }
      ).sessionInitScriptIdentifiers;
      assert.equal(idMap.size, 1);
      assert.ok(idMap.has("session-1"));

      // Simulate same-tab detach followed by re-attach on a new sessionId.
      mock.sendEvent("Target.detachedFromTarget", { sessionId: "session-1" });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(idMap.has("session-1"), false, "detach must clean up session identifier map");

      mock.sendEvent("Target.attachedToTarget", {
        sessionId: "session-reattached",
        targetInfo: { targetId: "target-1", type: "page" },
      });
      await new Promise((r) => setTimeout(r, 50));
      assert.ok(
        idMap.has("session-reattached"),
        "same-tab re-attach must re-register init scripts on new session",
      );

      // Simulate disconnect + reconnect: teardown clears old map, reconnect reapplies scripts.
      cdp.disconnect();
      assert.equal(idMap.size, 0, "teardownSocket must clear per-session identifier map");
      assert.equal(cdp.listInitScripts().length, 1, "registry must survive reconnect");

      await cdp.connect();
      assert.equal(idMap.size, 1, "reconnect must re-apply registered init scripts");
    } finally {
      cdp.disconnect();
      await mock.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Command dispatch & /status HTTP endpoint
// ---------------------------------------------------------------------------

describe("init_script command dispatch & /status endpoint", () => {
  it("dispatches add, list, remove, clear and blocks remote Hub callers by default", async () => {
    const dir = makeTempDir("bb-init-dispatch-");
    const scriptPath = path.join(dir, "stub.js");
    writeFileSync(scriptPath, "window.__stub = 42;", "utf8");

    const mock = await startMockCdpServer(["target-1"]);
    const tabManager = new TabStateManager();
    const cdp = new CdpConnection("127.0.0.1", 9222, tabManager, mock.wsUrl, {
      autoReconnect: false,
    });

    try {
      await cdp.connect();

      // Remote Hub caller is blocked by default.
      const hubRes = await dispatchRequest(
        cdp,
        { method: "init_script", action: "list" },
        { source: "hub" },
      );
      assert.ok(hubRes.error);
      assert.match(hubRes.error.message, /not available to remote callers/);

      // Local CLI add with missing file fails fast.
      const missingRes = await dispatchRequest(cdp, {
        method: "init_script",
        action: "add",
        path: path.join(dir, "missing.js"),
      });
      assert.ok(missingRes.error);
      assert.match(missingRes.error.message, /not found/i);

      // Local CLI add succeeds and returns stable ID + metadata.
      const addRes = await dispatchRequest(cdp, {
        method: "init_script",
        action: "add",
        path: scriptPath,
      });
      assert.equal(addRes.error, undefined);
      assert.equal(addRes.result?.initScript?.id, "init-1");
      assert.equal(addRes.result?.initScript?.path, scriptPath);
      assert.equal(addRes.result?.initScript?.origin, "runtime");

      // List returns active scripts.
      const listRes = await dispatchRequest(cdp, {
        method: "init_script",
        action: "list",
      });
      assert.equal(listRes.result?.initScripts?.length, 1);
      assert.equal(listRes.result?.initScripts?.[0].id, "init-1");

      // Remove by ID succeeds; unknown ID fails cleanly.
      const rmUnknown = await dispatchRequest(cdp, {
        method: "init_script",
        action: "remove",
        scriptId: "init-404",
      });
      assert.ok(rmUnknown.error);
      assert.match(rmUnknown.error.message, /not found/i);

      const rmRes = await dispatchRequest(cdp, {
        method: "init_script",
        action: "remove",
        scriptId: "init-1",
      });
      assert.equal(rmRes.error, undefined);
      assert.deepEqual(rmRes.result?.removedInitScriptIds, ["init-1"]);

      // Re-add and clear.
      await dispatchRequest(cdp, { method: "init_script", action: "add", path: scriptPath });
      const clearRes = await dispatchRequest(cdp, { method: "init_script", action: "clear" });
      assert.equal(clearRes.error, undefined);
      assert.deepEqual(clearRes.result?.removedInitScriptIds, ["init-2"]);
    } finally {
      cdp.disconnect();
      await mock.close();
    }
  });

  it("exposes startup initScripts in GET /status", async () => {
    const tabManager = new TabStateManager();
    const cdp = new CdpConnection("127.0.0.1", 9222, tabManager, undefined, {
      autoReconnect: false,
    });
    const server = new HttpServer({
      host: "127.0.0.1",
      port: 0,
      portFallback: false,
      token: "test-token",
      cdp,
      initScripts: ["/abs/a.js", "/abs/b.js"],
    });
    await server.start();
    try {
      const res = await fetch(`http://127.0.0.1:${server.boundPort}/status`, {
        headers: { Authorization: "Bearer test-token" },
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { initScripts?: string[] };
      assert.deepEqual(body.initScripts, ["/abs/a.js", "/abs/b.js"]);
    } finally {
      await server.stop();
    }
  });
});
