/**
 * Unit tests for OOPIF session attachment, cleanup, frame list, frame
 * resolution, and frame-scoped command routing using a local fake CDP server.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { CdpConnection } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";
import { dispatchRequest } from "../command-dispatch.js";

const { WebSocketServer } = createRequire(import.meta.url)("ws") as any;

const PAGE_TARGET_ID = "page-target-1";
const PAGE_SESSION_ID = "session-page-1";
const OOPIF_TARGET_ID = "oopif-target-1";
const OOPIF_SESSION_ID = "session-oopif-1";
const NESTED_OOPIF_TARGET_ID = "oopif-target-nested";
const NESTED_OOPIF_SESSION_ID = "session-oopif-nested";

interface RecordedSessionCall {
  sessionId: string;
  method: string;
  params: Record<string, any> | undefined;
}

interface FakeCdpServer {
  port: number;
  sessionCalls: RecordedSessionCall[];
  holdChildMethods: Set<string>;
  emit(event: Record<string, unknown>): void;
  setHandler(
    fn: (
      sessionId: string | undefined,
      method: string,
      params: Record<string, any> | undefined,
    ) => Record<string, unknown> | undefined | Promise<Record<string, unknown> | undefined>,
  ): void;
  close(): Promise<void>;
}

async function startFakeCdp(): Promise<FakeCdpServer> {
  const sockets = new Set<any>();
  const sessionCalls: RecordedSessionCall[] = [];
  const holdChildMethods = new Set<string>();
  let customHandler:
    | ((
        sessionId: string | undefined,
        method: string,
        params: Record<string, any> | undefined,
      ) => Record<string, unknown> | undefined | Promise<Record<string, unknown> | undefined>)
    | null = null;

  const httpServer: Server = createServer((req, res) => {
    if (req.url === "/json/version") {
      res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
      res.end(
        JSON.stringify({
          Browser: "FakeChrome/0.0",
          webSocketDebuggerUrl: `ws://127.0.0.1:${state.port}/devtools/browser/fake`,
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });
  const wss = new WebSocketServer({ server: httpServer });

  const state: FakeCdpServer = {
    port: 0,
    sessionCalls,
    holdChildMethods,
    emit(event) {
      const payload = JSON.stringify(event);
      for (const socket of sockets) {
        socket.send(payload);
      }
    },
    setHandler(fn) {
      customHandler = fn;
    },
    async close() {
      for (const socket of sockets) socket.terminate();
      sockets.clear();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };

  wss.on("connection", (socket: any) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.on("message", async (raw: any) => {
      const message = JSON.parse(String(raw));
      const { id, method, params, sessionId } = message as {
        id: number;
        method: string;
        params?: Record<string, any>;
        sessionId?: string;
      };

      if (sessionId) {
        sessionCalls.push({ sessionId, method, params });
      }

      if (sessionId === OOPIF_SESSION_ID && holdChildMethods.has(method)) {
        // Deliberately leave pending to simulate a slow/stuck third-party OOPIF.
        return;
      }

      const reply = (result: Record<string, unknown>): void => {
        socket.send(JSON.stringify({ id, ...(sessionId ? { sessionId } : {}), result }));
      };

      if (customHandler) {
        const custom = await customHandler(sessionId, method, params);
        if (custom !== undefined) {
          reply(custom);
          return;
        }
      }

      switch (method) {
        case "Target.setDiscoverTargets":
          reply({});
          return;
        case "Target.getTargets":
          reply({
            targetInfos: [
              {
                targetId: PAGE_TARGET_ID,
                type: "page",
                title: "Main Page",
                url: "http://127.0.0.1:8080/top",
              },
              {
                targetId: OOPIF_TARGET_ID,
                type: "iframe",
                title: "Cross-Origin Frame",
                url: "http://localhost:8080/oopif",
              },
            ],
          });
          return;
        case "Target.attachToTarget":
          reply({ sessionId: PAGE_SESSION_ID });
          return;
        case "Target.setAutoAttach":
          reply({});
          return;
        case "Page.enable":
        case "Runtime.enable":
        case "DOM.enable":
        case "Accessibility.enable":
        case "Network.enable":
        case "Log.enable":
          reply({});
          return;
        default:
          reply({});
      }
    });
  });

  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  state.port = (httpServer.address() as AddressInfo).port;
  return state;
}

async function until(
  predicate: () => boolean,
  label: string,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

describe("OOPIF session tracking and frame-scoped command routing", () => {
  it("enables Target.setAutoAttach on page attach, tracks OOPIF child sessions without adding them to tab list, and bounds slow OOPIF enablement", async () => {
    const fake = await startFakeCdp();
    const tabManager = new TabStateManager();
    const cdp = new CdpConnection("127.0.0.1", fake.port, tabManager, undefined, {
      autoReconnect: false,
      attachEnableTimeoutMs: 80,
      commandTimeoutMs: 500,
    });

    try {
      await cdp.connect();

      // 1. Target.setAutoAttach must be sent on the page session with flatten: true.
      const autoAttachCall = fake.sessionCalls.find(
        (c) => c.sessionId === PAGE_SESSION_ID && c.method === "Target.setAutoAttach",
      );
      assert.ok(autoAttachCall, "expected Target.setAutoAttach on page session");
      assert.deepEqual(autoAttachCall.params, {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
      });

      // 2. tab list must only contain the top-level page target, never iframe targets.
      const tabListRes = await dispatchRequest(cdp, { method: "tab_list" });
      assert.equal(tabListRes.error, undefined);
      assert.equal(tabListRes.result?.tabs?.length, 1);
      assert.equal(tabListRes.result?.tabs?.[0].url, "http://127.0.0.1:8080/top");

      // 3. Simulate a slow third-party OOPIF attaching (DOM.enable hangs).
      fake.holdChildMethods.add("DOM.enable");
      fake.emit({
        sessionId: PAGE_SESSION_ID,
        method: "Target.attachedToTarget",
        params: {
          sessionId: OOPIF_SESSION_ID,
          targetInfo: {
            targetId: OOPIF_TARGET_ID,
            type: "iframe",
            title: "Cross-Origin Frame",
            url: "http://localhost:8080/oopif",
          },
          waitingForDebugger: false,
        },
      });

      await until(() => cdp.childSessionCount === 1, "OOPIF child session tracked");

      // Bounded enablement finishes promptly despite DOM.enable hanging.
      await cdp.waitForSessionReady(OOPIF_SESSION_ID);

      // Verify Page, Runtime, DOM, and nested Target.setAutoAttach were requested on the child session (Accessibility.enable must be omitted).
      const childMethods = new Set(
        fake.sessionCalls
          .filter((c) => c.sessionId === OOPIF_SESSION_ID)
          .map((c) => c.method),
      );
      assert.ok(childMethods.has("Page.enable"), "child Page.enable");
      assert.ok(childMethods.has("Runtime.enable"), "child Runtime.enable");
      assert.ok(childMethods.has("DOM.enable"), "child DOM.enable");
      assert.equal(
        childMethods.has("Accessibility.enable"),
        false,
        "child session must not send Accessibility.enable",
      );
      assert.ok(childMethods.has("Target.setAutoAttach"), "child nested Target.setAutoAttach");

      // Still only 1 tab in tab list.
      const tabListAfter = await dispatchRequest(cdp, { method: "tab_list" });
      assert.equal(tabListAfter.error, undefined);
      assert.equal(tabListAfter.result?.tabs?.length, 1);
    } finally {
      cdp.disconnect();
      await fake.close();
    }
  });

  it("cleans up child session maps, rejects pending child commands, and resets activeFrameId on Target.detachedFromTarget", async () => {
    const fake = await startFakeCdp();
    const tabManager = new TabStateManager();
    const cdp = new CdpConnection("127.0.0.1", fake.port, tabManager, undefined, {
      autoReconnect: false,
      attachEnableTimeoutMs: 200,
      commandTimeoutMs: 2000,
    });

    try {
      await cdp.connect();

      // Attach OOPIF child session + emit its default execution context.
      fake.emit({
        sessionId: PAGE_SESSION_ID,
        method: "Target.attachedToTarget",
        params: {
          sessionId: OOPIF_SESSION_ID,
          targetInfo: {
            targetId: OOPIF_TARGET_ID,
            type: "iframe",
            title: "Cross-Origin",
            url: "http://localhost:8080/oopif",
          },
          waitingForDebugger: false,
        },
      });
      await until(() => cdp.childSessionCount === 1, "OOPIF attached");
      await cdp.waitForSessionReady(OOPIF_SESSION_ID);

      fake.emit({
        sessionId: OOPIF_SESSION_ID,
        method: "Runtime.executionContextCreated",
        params: {
          context: {
            id: 77,
            auxData: { frameId: OOPIF_TARGET_ID, isDefault: true },
          },
        },
      });

      const tab = tabManager.getTab(PAGE_TARGET_ID)!;
      tab.activeFrameId = OOPIF_TARGET_ID;

      // Start a pending command on the OOPIF session that never replies.
      fake.holdChildMethods.add("Runtime.evaluate");
      const pendingCmd = cdp.sendToSession(OOPIF_SESSION_ID, "Runtime.evaluate", {
        expression: "1+1",
      });

      // Detach the OOPIF session.
      fake.emit({
        sessionId: PAGE_SESSION_ID,
        method: "Target.detachedFromTarget",
        params: { sessionId: OOPIF_SESSION_ID, targetId: OOPIF_TARGET_ID },
      });

      await assert.rejects(pendingCmd, /Session closed/);
      assert.equal(cdp.childSessionCount, 0);
      assert.equal(tab.activeFrameId, null, "activeFrameId must reset on OOPIF detach");
      assert.equal(tab.detachedFrameId, OOPIF_TARGET_ID);

      // Next frame-scoped command returns an actionable error and does not silently run on main frame.
      const evalRes = await dispatchRequest(cdp, {
      method: "eval",
        script: "location.href",
      });
      assert.ok(evalRes.error, "expected error response after OOPIF detach");
      const errMsg = typeof evalRes.error === "string" ? evalRes.error : evalRes.error.message;
      assert.match(errMsg, /detached/i);
      assert.match(errMsg, /frame main|frame list/i);
    } finally {
      cdp.disconnect();
      await fake.close();
    }
  });

  it("supports frame_list, frame <target> (selector, ref, name, URL, nested), frame_main, and routes eval/scroll/upload/snap through the OOPIF session", async () => {
    const fake = await startFakeCdp();
    const tabManager = new TabStateManager();
    const cdp = new CdpConnection("127.0.0.1", fake.port, tabManager, undefined, {
      autoReconnect: false,
      attachEnableTimeoutMs: 200,
      commandTimeoutMs: 2000,
    });

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bb-oopif-upload-"));
    const uploadFile = path.join(tmpDir, "sample.txt");
    writeFileSync(uploadFile, "hello oopif");

    const setFileInputCalls: Array<{ sessionId: string | undefined; params: any }> = [];
    const evalCalls: Array<{ sessionId: string | undefined; contextId: any; expression: string }> = [];

    fake.setHandler((sessionId, method, params) => {
      if (method === "Page.getFrameTree") {
        if (sessionId === PAGE_SESSION_ID) {
          return {
            frameTree: {
              frame: { id: "F-MAIN", url: "http://127.0.0.1:8080/top", name: "" },
              childFrames: [
                {
                  frame: {
                    id: "F-SAME",
                    parentId: "F-MAIN",
                    url: "http://127.0.0.1:8080/same",
                    name: "sameFrame",
                  },
                },
                {
                  frame: {
                    id: OOPIF_TARGET_ID,
                    parentId: "F-MAIN",
                    url: "http://localhost:8080/oopif",
                    name: "crossFrame",
                  },
                },
              ],
            },
          };
        }
        if (sessionId === OOPIF_SESSION_ID) {
          return {
            frameTree: {
              frame: {
                id: OOPIF_TARGET_ID,
                parentId: "F-MAIN",
                url: "http://localhost:8080/oopif",
                name: "crossFrame",
              },
              childFrames: [
                {
                  frame: {
                    id: NESTED_OOPIF_TARGET_ID,
                    parentId: OOPIF_TARGET_ID,
                    url: "http://127.0.0.1:8080/nested",
                    name: "nestedFrame",
                  },
                },
              ],
            },
          };
        }
        if (sessionId === NESTED_OOPIF_SESSION_ID) {
          return {
            frameTree: {
              frame: {
                id: NESTED_OOPIF_TARGET_ID,
                parentId: OOPIF_TARGET_ID,
                url: "http://127.0.0.1:8080/nested",
                name: "nestedFrame",
              },
            },
          };
        }
      }

      if (method === "DOM.getDocument") {
        if (sessionId === PAGE_SESSION_ID) {
          return { root: { nodeId: 1, backendNodeId: 100 } };
        }
        if (sessionId === OOPIF_SESSION_ID) {
          return { root: { nodeId: 10, backendNodeId: 200 } };
        }
      }

      if (method === "DOM.querySelector") {
        if (sessionId === PAGE_SESSION_ID && params?.selector === "#cross-iframe") {
          return { nodeId: 22 };
        }
        if (sessionId === OOPIF_SESSION_ID && params?.selector === "#nested-iframe") {
          return { nodeId: 33 };
        }
        return { nodeId: 0 };
      }

      if (method === "DOM.querySelectorAll") {
        if (sessionId === OOPIF_SESSION_ID && params?.selector === "input[type=file]") {
          return { nodeIds: [44] };
        }
        return { nodeIds: [] };
      }

      if (method === "DOM.describeNode") {
        if (sessionId === PAGE_SESSION_ID && (params?.nodeId === 22 || params?.backendNodeId === 522)) {
          return { node: { nodeId: 22, backendNodeId: 522, nodeName: "IFRAME", frameId: OOPIF_TARGET_ID } };
        }
        if (sessionId === OOPIF_SESSION_ID && params?.nodeId === 33) {
          return {
            node: { nodeId: 33, backendNodeId: 533, nodeName: "IFRAME", frameId: NESTED_OOPIF_TARGET_ID },
          };
        }
        if (sessionId === OOPIF_SESSION_ID && params?.nodeId === 44) {
          return {
            node: {
              nodeId: 44,
              backendNodeId: 544,
              nodeName: "INPUT",
              attributes: ["type", "file"],
            },
          };
        }
      }

      if (method === "DOM.setFileInputFiles") {
        setFileInputCalls.push({ sessionId, params });
        return {};
      }

      if (method === "Runtime.evaluate") {
        const expr = String(params?.expression ?? "");
        evalCalls.push({ sessionId, contextId: params?.contextId, expression: expr });
        if (expr.includes("window.scrollBy")) {
          return {
            result: {
              type: "string",
              value: JSON.stringify({ scrollX: 0, scrollY: 300, maxX: 0, maxY: 1200 }),
            },
          };
        }
        return {
          result: {
            type: "string",
            value:
              sessionId === OOPIF_SESSION_ID
                ? "oopif-eval-ok"
                : sessionId === NESTED_OOPIF_SESSION_ID
                  ? "nested-eval-ok"
                  : "main-eval-ok",
          },
        };
      }

      return undefined;
    });

    try {
      await cdp.connect();

      // Attach OOPIF + nested OOPIF and register execution contexts.
      fake.emit({
        sessionId: PAGE_SESSION_ID,
        method: "Target.attachedToTarget",
        params: {
          sessionId: OOPIF_SESSION_ID,
          targetInfo: {
            targetId: OOPIF_TARGET_ID,
            type: "iframe",
            title: "Cross-Origin",
            url: "http://localhost:8080/oopif",
          },
          waitingForDebugger: false,
        },
      });
      fake.emit({
        sessionId: OOPIF_SESSION_ID,
        method: "Target.attachedToTarget",
        params: {
          sessionId: NESTED_OOPIF_SESSION_ID,
          targetInfo: {
            targetId: NESTED_OOPIF_TARGET_ID,
            type: "iframe",
            title: "Nested",
            url: "http://127.0.0.1:8080/nested",
          },
          waitingForDebugger: false,
        },
      });
      await until(() => cdp.childSessionCount === 2, "both OOPIFs attached");
      await cdp.waitForSessionReady(OOPIF_SESSION_ID);
      await cdp.waitForSessionReady(NESTED_OOPIF_SESSION_ID);

      fake.emit({
        sessionId: PAGE_SESSION_ID,
        method: "Runtime.executionContextCreated",
        params: { context: { id: 11, auxData: { frameId: "F-MAIN", isDefault: true } } },
      });
      fake.emit({
        sessionId: PAGE_SESSION_ID,
        method: "Runtime.executionContextCreated",
        params: { context: { id: 12, auxData: { frameId: "F-SAME", isDefault: true } } },
      });
      fake.emit({
        sessionId: OOPIF_SESSION_ID,
        method: "Runtime.executionContextCreated",
        params: { context: { id: 21, auxData: { frameId: OOPIF_TARGET_ID, isDefault: true } } },
      });
      fake.emit({
        sessionId: NESTED_OOPIF_SESSION_ID,
        method: "Runtime.executionContextCreated",
        params: {
          context: { id: 31, auxData: { frameId: NESTED_OOPIF_TARGET_ID, isDefault: true } },
        },
      });
      await until(
        () => cdp.getFrameExecutionContextId(PAGE_TARGET_ID, NESTED_OOPIF_TARGET_ID) === 31,
        "execution contexts recorded",
      );

      // 1. frame_list returns all 4 frames with accurate origin & depth.
      const listRes = await dispatchRequest(cdp, { method: "frame_list" });
      assert.equal(listRes.error, undefined);
      const frames = listRes.result?.frames ?? [];
      assert.equal(frames.length, 4);
      assert.deepEqual(
        frames.map((f) => ({ id: f.frameId, origin: f.origin, depth: f.depth, isMain: f.isMain })),
        [
          { id: "F-MAIN", origin: "same-origin", depth: 0, isMain: true },
          { id: "F-SAME", origin: "same-origin", depth: 1, isMain: false },
          { id: OOPIF_TARGET_ID, origin: "cross-origin", depth: 1, isMain: false },
          { id: NESTED_OOPIF_TARGET_ID, origin: "cross-origin", depth: 2, isMain: false },
        ],
      );

      // 2. Switch to OOPIF by CSS selector.
      const byCss = await dispatchRequest(cdp, {
      method: "frame",
        selector: "#cross-iframe",
      });
      assert.equal(byCss.error, undefined);
      assert.equal(byCss.result?.frameInfo?.frameId, OOPIF_TARGET_ID);
      assert.equal(byCss.result?.frameInfo?.origin, "cross-origin");

      // 3. eval routes through OOPIF session + contextId 21.
      const evalRes = await dispatchRequest(cdp, {
      method: "eval",
        script: "document.title",
      });
      assert.equal(evalRes.error, undefined);
      assert.equal(evalRes.result?.result, "oopif-eval-ok");
      const titleEval = evalCalls.find((c) => c.expression.includes("document.title"));
      assert.ok(titleEval, "expected document.title eval call");
      assert.equal(titleEval.sessionId, OOPIF_SESSION_ID);
      assert.equal(titleEval.contextId, 21);

      // 4. scroll routes through OOPIF session + contextId 21.
      const scrollRes = await dispatchRequest(cdp, {
      method: "scroll",
        direction: "down",
        pixels: 300,
      });
      assert.equal(scrollRes.error, undefined);
      const scrollEval = evalCalls.find((c) => c.expression.includes("scrollBy"));
      assert.ok(scrollEval, "expected scrollBy eval call");
      assert.equal(scrollEval.sessionId, OOPIF_SESSION_ID);
      assert.equal(scrollEval.contextId, 21);

      // 5. upload routes DOM.querySelectorAll & DOM.setFileInputFiles through OOPIF session.
      const uploadRes = await dispatchRequest(cdp, {
      method: "upload",
        selector: "input[type=file]",
        files: [uploadFile],
      });
      assert.equal(uploadRes.error, undefined);
      assert.equal(setFileInputCalls.length, 1);
      assert.equal(setFileInputCalls[0].sessionId, OOPIF_SESSION_ID);
      assert.deepEqual(setFileInputCalls[0].params.files, [uploadFile]);

      // 6. Switch to nested frame by CSS selector (found inside OOPIF session).
      const byNestedCss = await dispatchRequest(cdp, {
      method: "frame",
        selector: "#nested-iframe",
      });
      assert.equal(byNestedCss.error, undefined);
      assert.equal(byNestedCss.result?.frameInfo?.frameId, NESTED_OOPIF_TARGET_ID);

      // 7. Switch by frame name and by URL.
      const byName = await dispatchRequest(cdp, {
      method: "frame",
        selector: "crossFrame",
      });
      assert.equal(byName.error, undefined);
      assert.equal(byName.result?.frameInfo?.frameId, OOPIF_TARGET_ID);

      const byUrl = await dispatchRequest(cdp, {
      method: "frame",
        selector: "http://127.0.0.1:8080/nested",
      });
      assert.equal(byUrl.error, undefined);
      assert.equal(byUrl.result?.frameInfo?.frameId, NESTED_OOPIF_TARGET_ID);

      // 8. Switch by element ref (@9).
      const tab = tabManager.getTab(PAGE_TARGET_ID)!;
      tab.refs = {
        "9": {
          backendDOMNodeId: 522,
          role: "iframe",
          name: "crossFrame",
          tagName: "iframe",
        },
      };
      const byRef = await dispatchRequest(cdp, {
      method: "frame",
        selector: "@9",
      });
      assert.equal(byRef.error, undefined);
      assert.equal(byRef.result?.frameInfo?.frameId, OOPIF_TARGET_ID);

      // 9. frame_main restores routing to the top-level page.
      const mainRes = await dispatchRequest(cdp, { method: "frame_main" });
      assert.equal(mainRes.error, undefined);
      assert.equal(tab.activeFrameId, null);

      const mainEval = await dispatchRequest(cdp, {
      method: "eval",
        script: "document.title",
      });
      assert.equal(mainEval.error, undefined);
      assert.equal(mainEval.result?.result, "main-eval-ok");
    } finally {
      cdp.disconnect();
      await fake.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("routes download <ref> DOM.resolveNode and Runtime.callFunctionOn through the OOPIF session for image and non-image refs", async () => {
    const fake = await startFakeCdp();
    const tabManager = new TabStateManager();
    const cdp = new CdpConnection("127.0.0.1", fake.port, tabManager, undefined, {
      autoReconnect: false,
      attachEnableTimeoutMs: 200,
      commandTimeoutMs: 2000,
    });

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bb-oopif-dl-"));
    const resolveNodeCalls: Array<{ sessionId: string | undefined; backendNodeId: number }> = [];
    const callFunctionCalls: Array<{ sessionId: string | undefined; objectId: string }> = [];

    fake.setHandler((sessionId, method, params) => {
      if (method === "Page.getFrameTree") {
        if (sessionId === PAGE_SESSION_ID) {
          return {
            frameTree: {
              frame: { id: "F-MAIN", url: "http://127.0.0.1:8080/top", name: "" },
              childFrames: [
                {
                  frame: {
                    id: OOPIF_TARGET_ID,
                    parentId: "F-MAIN",
                    url: "http://localhost:8080/oopif",
                    name: "crossFrame",
                  },
                },
              ],
            },
          };
        }
        if (sessionId === OOPIF_SESSION_ID) {
          return {
            frameTree: {
              frame: {
                id: OOPIF_TARGET_ID,
                parentId: "F-MAIN",
                url: "http://localhost:8080/oopif",
                name: "crossFrame",
              },
            },
          };
        }
      }

      if (method === "DOM.resolveNode") {
        resolveNodeCalls.push({ sessionId, backendNodeId: Number(params?.backendNodeId) });
        if (sessionId !== OOPIF_SESSION_ID) {
          throw new Error("DOM.resolveNode must target OOPIF session");
        }
        if (params?.backendNodeId === 701) {
          return { object: { objectId: "obj-oopif-img" } };
        }
        if (params?.backendNodeId === 702) {
          return { object: { objectId: "obj-oopif-link" } };
        }
      }

      if (method === "Runtime.callFunctionOn") {
        callFunctionCalls.push({ sessionId, objectId: String(params?.objectId ?? "") });
        if (sessionId !== OOPIF_SESSION_ID) {
          throw new Error("Runtime.callFunctionOn must target OOPIF session");
        }
        if (params?.objectId === "obj-oopif-img") {
          return { result: { type: "string", value: "https://cdn.example.com/photo.png" } };
        }
        if (params?.objectId === "obj-oopif-link") {
          const fnDecl = String(params?.functionDeclaration ?? "");
          if (fnDecl.includes("currentSrc")) {
            return { result: { type: "object", subtype: "null", value: null } };
          }
          return {
            result: {
              type: "object",
              value: { x: 25, y: 20, width: 40, height: 20, inViewport: true },
            },
          };
        }
      }

      if (method === "DOM.getBoxModel") {
        // Trigger click on non-image link ref inside OOPIF
        return { model: { content: [10, 10, 50, 10, 50, 30, 10, 30] } };
      }

      if (method === "Runtime.evaluate") {
        const expr = String(params?.expression ?? "");
        if (expr.includes("cdn.example.com/photo.png")) {
          return {
            result: {
              type: "object",
              value: {
                data: Buffer.from("fake-png-bytes").toString("base64"),
                mimeType: "image/png",
              },
            },
          };
        }
        return { result: { type: "string", value: "ok" } };
      }

      return undefined;
    });

    try {
      await cdp.connect();
      fake.emit({
        sessionId: PAGE_SESSION_ID,
        method: "Target.attachedToTarget",
        params: {
          sessionId: OOPIF_SESSION_ID,
          targetInfo: {
            targetId: OOPIF_TARGET_ID,
            type: "iframe",
            title: "Cross-Origin",
            url: "http://localhost:8080/oopif",
          },
          waitingForDebugger: false,
        },
      });
      await until(() => cdp.childSessionCount === 1, "OOPIF attached");
      await cdp.waitForSessionReady(OOPIF_SESSION_ID);

      fake.emit({
        sessionId: OOPIF_SESSION_ID,
        method: "Runtime.executionContextCreated",
        params: { context: { id: 21, auxData: { frameId: OOPIF_TARGET_ID, isDefault: true } } },
      });
      await until(
        () => cdp.getFrameExecutionContextId(PAGE_TARGET_ID, OOPIF_TARGET_ID) === 21,
        "OOPIF execution context recorded",
      );

      // Switch active frame to the OOPIF
      const switchRes = await dispatchRequest(cdp, { method: "frame", selector: "crossFrame" });
      assert.equal(switchRes.error, undefined);

      const tab = tabManager.getTab(PAGE_TARGET_ID)!;
      tab.refs = {
        "1": { backendDOMNodeId: 701, role: "img", name: "Photo", tagName: "img" },
        "2": { backendDOMNodeId: 702, role: "link", name: "Report", tagName: "a" },
      };

      // 1. Image ref inside OOPIF resolves via OOPIF session
      const imgOut = path.join(tmpDir, "photo.png");
      const imgRes = await dispatchRequest(cdp, {
        method: "download",
        ref: "1",
        path: imgOut,
      });
      assert.equal(imgRes.error, undefined);
      assert.equal(imgRes.result?.downloadedImage?.path, imgOut);
      assert.ok(
        resolveNodeCalls.some((c) => c.sessionId === OOPIF_SESSION_ID && c.backendNodeId === 701),
        "DOM.resolveNode for image ref must route through OOPIF session",
      );
      assert.ok(
        callFunctionCalls.some((c) => c.sessionId === OOPIF_SESSION_ID && c.objectId === "obj-oopif-img"),
        "Runtime.callFunctionOn for image ref must route through OOPIF session",
      );

      // 2. Non-image ref inside OOPIF resolves null via OOPIF session and falls through to click+wait
      const stagingFile = path.join(tmpDir, "staged-oopif-dl");
      writeFileSync(stagingFile, "report-content");
      const fileOut = path.join(tmpDir, "report.pdf");
      setTimeout(() => {
        tabManager.recordDownloadWillBegin({
          guid: "oopif-dl-1",
          url: "http://localhost:8080/report.pdf",
          suggestedFilename: "report.pdf",
          stagingPath: stagingFile,
        });
        tabManager.updateDownloadProgress({
          guid: "oopif-dl-1",
          totalBytes: 14,
          receivedBytes: 14,
          state: "completed",
        });
      }, 25);

      const linkRes = await dispatchRequest(cdp, {
        method: "download",
        ref: "2",
        path: fileOut,
        timeoutMs: 2000,
      });
      assert.equal(linkRes.error, undefined);
      assert.equal(linkRes.result?.downloadedFile?.path, fileOut);
      assert.ok(
        resolveNodeCalls.some((c) => c.sessionId === OOPIF_SESSION_ID && c.backendNodeId === 702),
        "DOM.resolveNode for non-image ref must route through OOPIF session",
      );
      assert.ok(
        callFunctionCalls.some((c) => c.sessionId === OOPIF_SESSION_ID && c.objectId === "obj-oopif-link"),
        "Runtime.callFunctionOn for non-image ref must route through OOPIF session",
      );
    } finally {
      cdp.disconnect();
      await fake.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("uses in-memory frame-tree fast-path for exact name, URL, and frameId, skips CSS probes for URLs, and preserves CSS selector & error semantics", async () => {
    const fake = await startFakeCdp();
    const tabManager = new TabStateManager();
    const cdp = new CdpConnection("127.0.0.1", fake.port, tabManager, undefined, {
      autoReconnect: false,
      attachEnableTimeoutMs: 200,
      commandTimeoutMs: 2000,
    });

    const OOPIF_2_TARGET = "oopif-target-2";
    const OOPIF_2_SESSION = "session-oopif-2";
    const OOPIF_3_TARGET = "oopif-target-3";
    const OOPIF_3_SESSION = "session-oopif-3";

    fake.setHandler((sessionId, method, params) => {
      if (method === "Page.getFrameTree") {
        if (sessionId === PAGE_SESSION_ID) {
          return {
            frameTree: {
              frame: { id: "F-MAIN", url: "https://top.example/app", name: "" },
              childFrames: [
                {
                  frame: {
                    id: "F-SAME",
                    parentId: "F-MAIN",
                    url: "https://top.example/same",
                    name: "sameFrame",
                  },
                },
                {
                  frame: {
                    id: OOPIF_TARGET_ID,
                    parentId: "F-MAIN",
                    url: "https://embed-1.example/widget",
                    name: "iframe",
                  },
                },
                {
                  frame: {
                    id: OOPIF_2_TARGET,
                    parentId: "F-MAIN",
                    url: "https://embed-2.example/panel",
                    name: "panelFrame",
                  },
                },
                {
                  frame: {
                    id: OOPIF_3_TARGET,
                    parentId: "F-MAIN",
                    url: "https://embed-3.example/chart",
                    name: "chartFrame",
                  },
                },
              ],
            },
          };
        }
        if (sessionId === OOPIF_SESSION_ID) {
          return {
            frameTree: {
              frame: {
                id: OOPIF_TARGET_ID,
                parentId: "F-MAIN",
                url: "https://embed-1.example/widget",
                name: "iframe",
              },
              childFrames: [
                {
                  frame: {
                    id: NESTED_OOPIF_TARGET_ID,
                    parentId: OOPIF_TARGET_ID,
                    url: "https://nested.example/inner",
                    name: "nestedFrame",
                  },
                },
              ],
            },
          };
        }
        if (sessionId === OOPIF_2_SESSION) {
          return {
            frameTree: {
              frame: {
                id: OOPIF_2_TARGET,
                parentId: "F-MAIN",
                url: "https://embed-2.example/panel",
                name: "panelFrame",
              },
            },
          };
        }
        if (sessionId === OOPIF_3_SESSION) {
          return {
            frameTree: {
              frame: {
                id: OOPIF_3_TARGET,
                parentId: "F-MAIN",
                url: "https://embed-3.example/chart",
                name: "chartFrame",
              },
            },
          };
        }
      }

      if (method === "DOM.getDocument") {
        return { root: { nodeId: sessionId === PAGE_SESSION_ID ? 1 : 10 } };
      }

      if (method === "DOM.querySelector") {
        if (sessionId === PAGE_SESSION_ID && params?.selector === "#not-an-iframe") {
          return { nodeId: 50 };
        }
        if (sessionId === PAGE_SESSION_ID && params?.selector === "#missing-frame-id") {
          return { nodeId: 51 };
        }
        if (
          sessionId === PAGE_SESSION_ID &&
          params?.selector === 'iframe[src^="https://"]'
        ) {
          return { nodeId: 52 };
        }
        if (
          sessionId === OOPIF_SESSION_ID &&
          (params?.selector === "#nested-iframe" ||
            params?.selector === "iframe" ||
            params?.selector === '[src*="http://"]')
        ) {
          return { nodeId: 60 };
        }
        return { nodeId: 0 };
      }

      if (method === "DOM.describeNode") {
        if (sessionId === PAGE_SESSION_ID && params?.nodeId === 50) {
          return { node: { nodeId: 50, nodeName: "DIV" } };
        }
        if (sessionId === PAGE_SESSION_ID && params?.nodeId === 51) {
          return { node: { nodeId: 51, nodeName: "IFRAME" } };
        }
        if (sessionId === PAGE_SESSION_ID && params?.nodeId === 52) {
          return {
            node: {
              nodeId: 52,
              nodeName: "IFRAME",
              frameId: OOPIF_2_TARGET,
              attributes: ["src", "https://embed-2.example/panel", "name", "panelFrame"],
            },
          };
        }
        if (sessionId === OOPIF_SESSION_ID && params?.nodeId === 60) {
          return {
            node: { nodeId: 60, nodeName: "IFRAME", frameId: NESTED_OOPIF_TARGET_ID },
          };
        }
        if (sessionId === PAGE_SESSION_ID && params?.objectId === "obj-same-nested") {
          return {
            node: {
              nodeName: "IFRAME",
              frameId: "F-SAME-NESTED",
              attributes: ["name", "sameNested", "src", "https://top.example/same-nested"],
            },
          };
        }
      }

      if (method === "Runtime.evaluate") {
        const expr = String(params?.expression ?? "");
        if (params?.contextId === 12 && expr.includes("#same-nested-iframe")) {
          return { result: { type: "object", objectId: "obj-same-nested" } };
        }
        return { result: { type: "object", subtype: "null", value: null } };
      }

      return undefined;
    });

    try {
      await cdp.connect();

      for (const [sid, tid, url] of [
        [OOPIF_SESSION_ID, OOPIF_TARGET_ID, "https://embed-1.example/widget"],
        [OOPIF_2_SESSION, OOPIF_2_TARGET, "https://embed-2.example/panel"],
        [OOPIF_3_SESSION, OOPIF_3_TARGET, "https://embed-3.example/chart"],
      ] as const) {
        fake.emit({
          sessionId: PAGE_SESSION_ID,
          method: "Target.attachedToTarget",
          params: {
            sessionId: sid,
            targetInfo: { targetId: tid, type: "iframe", title: tid, url },
            waitingForDebugger: false,
          },
        });
      }
      await until(() => cdp.childSessionCount === 3, "all 3 OOPIFs attached");
      await Promise.all([
        cdp.waitForSessionReady(OOPIF_SESSION_ID),
        cdp.waitForSessionReady(OOPIF_2_SESSION),
        cdp.waitForSessionReady(OOPIF_3_SESSION),
      ]);

      fake.emit({
        sessionId: PAGE_SESSION_ID,
        method: "Runtime.executionContextCreated",
        params: { context: { id: 12, auxData: { frameId: "F-SAME", isDefault: true } } },
      });
      fake.emit({
        sessionId: PAGE_SESSION_ID,
        method: "Runtime.executionContextCreated",
        params: { context: { id: 13, auxData: { frameId: "F-SAME-NESTED", isDefault: true } } },
      });
      fake.emit({
        sessionId: OOPIF_SESSION_ID,
        method: "Runtime.executionContextCreated",
        params: { context: { id: 21, auxData: { frameId: OOPIF_TARGET_ID, isDefault: true } } },
      });
      fake.emit({
        sessionId: OOPIF_SESSION_ID,
        method: "Runtime.executionContextCreated",
        params: {
          context: { id: 22, auxData: { frameId: NESTED_OOPIF_TARGET_ID, isDefault: true } },
        },
      });
      fake.emit({
        sessionId: OOPIF_2_SESSION,
        method: "Runtime.executionContextCreated",
        params: { context: { id: 31, auxData: { frameId: OOPIF_2_TARGET, isDefault: true } } },
      });
      fake.emit({
        sessionId: OOPIF_3_SESSION,
        method: "Runtime.executionContextCreated",
        params: { context: { id: 41, auxData: { frameId: OOPIF_3_TARGET, isDefault: true } } },
      });
      await until(
        () =>
          cdp.getFrameExecutionContextId(PAGE_TARGET_ID, "F-SAME") === 12 &&
          cdp.getFrameExecutionContextId(PAGE_TARGET_ID, "F-SAME-NESTED") === 13 &&
          cdp.getFrameExecutionContextId(PAGE_TARGET_ID, OOPIF_TARGET_ID) === 21 &&
          cdp.getFrameExecutionContextId(PAGE_TARGET_ID, NESTED_OOPIF_TARGET_ID) === 22 &&
          cdp.getFrameExecutionContextId(PAGE_TARGET_ID, OOPIF_2_TARGET) === 31 &&
          cdp.getFrameExecutionContextId(PAGE_TARGET_ID, OOPIF_3_TARGET) === 41,
        "all frame execution contexts recorded",
      );

      const childSessionIds = new Set([OOPIF_SESSION_ID, OOPIF_2_SESSION, OOPIF_3_SESSION]);
      const countDomProbes = (startIdx: number, filterSessions: Set<string>) =>
        fake.sessionCalls
          .slice(startIdx)
          .filter(
            (c) =>
              filterSessions.has(c.sessionId) &&
              (c.method === "DOM.getDocument" || c.method === "DOM.querySelector"),
          ).length;

      // 1. Exact frame name resolves in-memory with 0 child-session DOM probes.
      let mark = fake.sessionCalls.length;
      const byName = await dispatchRequest(cdp, { method: "frame", selector: "panelFrame" });
      assert.equal(byName.error, undefined);
      assert.equal(byName.result?.frameInfo?.frameId, OOPIF_2_TARGET);
      assert.equal(countDomProbes(mark, childSessionIds), 0, "exact name emits 0 child DOM probes");

      // 2. Exact https:// URL skips both top-level and child-session DOM probes.
      mark = fake.sessionCalls.length;
      const byUrl = await dispatchRequest(cdp, {
        method: "frame",
        selector: "https://embed-3.example/chart",
      });
      assert.equal(byUrl.error, undefined);
      assert.equal(byUrl.result?.frameInfo?.frameId, OOPIF_3_TARGET);
      assert.equal(
        countDomProbes(mark, new Set([PAGE_SESSION_ID, ...childSessionIds])),
        0,
        "exact URL skips top-level and child DOM probes",
      );

      // 3. URL substring with https:// scheme also skips top-level and child DOM probes.
      mark = fake.sessionCalls.length;
      const byUrlPrefix = await dispatchRequest(cdp, {
        method: "frame",
        selector: "https://embed-2.example",
      });
      assert.equal(byUrlPrefix.error, undefined);
      assert.equal(byUrlPrefix.result?.frameInfo?.frameId, OOPIF_2_TARGET);
      assert.equal(
        countDomProbes(mark, new Set([PAGE_SESSION_ID, ...childSessionIds])),
        0,
        "URL substring skips top-level and child DOM probes",
      );

      // 4. Exact frameId resolves in-memory with 0 child-session DOM probes.
      await dispatchRequest(cdp, { method: "frame_main" });
      mark = fake.sessionCalls.length;
      const byFrameId = await dispatchRequest(cdp, { method: "frame", selector: OOPIF_3_TARGET });
      assert.equal(byFrameId.error, undefined);
      assert.equal(byFrameId.result?.frameInfo?.frameId, OOPIF_3_TARGET);
      assert.equal(
        countDomProbes(mark, childSessionIds),
        0,
        "exact frameId emits 0 child DOM probes",
      );

      // 5. Literal tag selector "iframe" still runs CSS selector search first even when a frame is named "iframe".
      await dispatchRequest(cdp, { method: "frame_main" });
      const byTag = await dispatchRequest(cdp, { method: "frame", selector: "iframe" });
      assert.equal(byTag.error, undefined);
      assert.equal(
        byTag.result?.frameInfo?.frameId,
        NESTED_OOPIF_TARGET_ID,
        'literal "iframe" selector must probe CSS selectors before exact name match',
      );

      // 6. Nested CSS selector inside OOPIF still resolves.
      await dispatchRequest(cdp, { method: "frame_main" });
      const byNestedCss = await dispatchRequest(cdp, {
        method: "frame",
        selector: "#nested-iframe",
      });
      assert.equal(byNestedCss.error, undefined);
      assert.equal(byNestedCss.result?.frameInfo?.frameId, NESTED_OOPIF_TARGET_ID);

      // 7. Nested same-origin selector resolves via execution context IIFE.
      await dispatchRequest(cdp, { method: "frame_main" });
      const bySameOriginNested = await dispatchRequest(cdp, {
        method: "frame",
        selector: "#same-nested-iframe",
      });
      assert.equal(bySameOriginNested.error, undefined);
      assert.equal(bySameOriginNested.result?.frameInfo?.frameId, "F-SAME-NESTED");

      // 8. Non-iframe CSS selector throws exact error.
      await dispatchRequest(cdp, { method: "frame_main" });
      const nonIframe = await dispatchRequest(cdp, {
        method: "frame",
        selector: "#not-an-iframe",
      });
      assert.ok(nonIframe.error);
      const nonIframeMsg =
        typeof nonIframe.error === "string" ? nonIframe.error : nonIframe.error.message;
      assert.equal(nonIframeMsg, "Element is not an iframe: div");

      // 9. Top-level iframe missing frameId throws exact error.
      const missingId = await dispatchRequest(cdp, {
        method: "frame",
        selector: "#missing-frame-id",
      });
      assert.ok(missingId.error);
      const missingIdMsg =
        typeof missingId.error === "string" ? missingId.error : missingId.error.message;
      assert.equal(missingIdMsg, "Cannot get iframe frameId: #missing-frame-id");

      // 10. CSS attribute selectors containing URL schemes must run DOM CSS probes (not skipCssProbes).
      await dispatchRequest(cdp, { method: "frame_main" });
      const byTopAttrUrl = await dispatchRequest(cdp, {
        method: "frame",
        selector: 'iframe[src^="https://"]',
      });
      assert.equal(byTopAttrUrl.error, undefined);
      assert.equal(byTopAttrUrl.result?.frameInfo?.frameId, OOPIF_2_TARGET);

      await dispatchRequest(cdp, { method: "frame_main" });
      const byNestedAttrUrl = await dispatchRequest(cdp, {
        method: "frame",
        selector: '[src*="http://"]',
      });
      assert.equal(byNestedAttrUrl.error, undefined);
      assert.equal(byNestedAttrUrl.result?.frameInfo?.frameId, NESTED_OOPIF_TARGET_ID);
    } finally {
      cdp.disconnect();
      await fake.close();
    }
  });

  it("prunes stale tab.frameSessions entries on page detach, context clear, main-frame navigation, session replacement, and re-attach", async () => {
    const fake = await startFakeCdp();
    const tabManager = new TabStateManager();
    const cdp = new CdpConnection("127.0.0.1", fake.port, tabManager, undefined, {
      autoReconnect: false,
      attachEnableTimeoutMs: 200,
      commandTimeoutMs: 2000,
    });

    let attachCount = 0;
    fake.setHandler((_sessionId, method) => {
      if (method === "Target.attachToTarget") {
        attachCount += 1;
        return { sessionId: attachCount === 1 ? PAGE_SESSION_ID : `session-page-reattach-${attachCount}` };
      }
      return undefined;
    });

    try {
      await cdp.connect();
      const tab = tabManager.getTab(PAGE_TARGET_ID)!;

      // Attach a live OOPIF child session.
      fake.emit({
        sessionId: PAGE_SESSION_ID,
        method: "Target.attachedToTarget",
        params: {
          sessionId: OOPIF_SESSION_ID,
          targetInfo: {
            targetId: OOPIF_TARGET_ID,
            type: "iframe",
            title: "Live OOPIF",
            url: "https://oopif.example/live",
          },
          waitingForDebugger: false,
        },
      });
      await until(() => cdp.childSessionCount === 1, "OOPIF attached");
      await cdp.waitForSessionReady(OOPIF_SESSION_ID);

      // 1. Runtime.executionContextsCleared prunes page-session entries, preserves OOPIF, resets activeFrameId & detachedFrameId.
      tab.setFrameSession({
        frameId: "F-MAIN",
        sessionId: PAGE_SESSION_ID,
        targetId: PAGE_TARGET_ID,
        isOopif: false,
        url: "http://127.0.0.1:8080/top",
      });
      tab.setFrameSession({
        frameId: "F-SAME-OLD",
        sessionId: PAGE_SESSION_ID,
        targetId: PAGE_TARGET_ID,
        isOopif: false,
        parentFrameId: "F-MAIN",
        url: "http://127.0.0.1:8080/old",
      });
      tab.activeFrameId = "F-SAME-OLD";

      fake.emit({
        sessionId: PAGE_SESSION_ID,
        method: "Runtime.executionContextsCleared",
        params: {},
      });
      await until(() => !tab.getFrameSession("F-SAME-OLD"), "context clear pruned page frames");
      assert.equal(tab.getFrameSession("F-MAIN"), undefined);
      assert.ok(tab.getFrameSession(OOPIF_TARGET_ID), "OOPIF mapping preserved on context clear");
      assert.equal(tab.activeFrameId, null);
      assert.equal(tab.detachedFrameId, null, "detachedFrameId reset to null on context clear");

      // 2. Main-frame Page.frameNavigated prunes stale page-session entries, records new main frame, preserves OOPIF, resets detachedFrameId.
      tab.setFrameSession({
        frameId: "F-STALE-CHILD",
        sessionId: PAGE_SESSION_ID,
        targetId: PAGE_TARGET_ID,
        isOopif: false,
        parentFrameId: "F-MAIN",
        url: "http://127.0.0.1:8080/stale-child",
      });
      tab.activeFrameId = "F-STALE-CHILD";

      fake.emit({
        sessionId: PAGE_SESSION_ID,
        method: "Page.frameNavigated",
        params: {
          frame: { id: "F-MAIN-NEW", url: "http://127.0.0.1:8080/next", name: "" },
        },
      });
      await until(() => tab.getFrameSession("F-MAIN-NEW") !== undefined, "new main frame recorded");
      assert.equal(
        tab.getFrameSession("F-STALE-CHILD"),
        undefined,
        "stale child frame pruned on main-frame navigation",
      );
      assert.ok(
        tab.getFrameSession(OOPIF_TARGET_ID),
        "OOPIF mapping preserved on main-frame navigation",
      );
      assert.equal(tab.activeFrameId, null);
      assert.equal(
        tab.detachedFrameId,
        null,
        "detachedFrameId reset to null on main-frame navigation",
      );

      // 3. Target.attachedToTarget replacing page session prunes previous session's entries while keeping OOPIF.
      const REPLACEMENT_SESSION_ID = "session-page-2";
      fake.emit({
        method: "Target.attachedToTarget",
        params: {
          sessionId: REPLACEMENT_SESSION_ID,
          targetInfo: {
            targetId: PAGE_TARGET_ID,
            type: "page",
            title: "Main Page",
            url: "http://127.0.0.1:8080/next",
          },
          waitingForDebugger: false,
        },
      });
      await until(
        () => tab.getFrameSession("F-MAIN-NEW") === undefined,
        "session replacement pruned previous page session entries",
      );
      assert.ok(
        tab.getFrameSession(OOPIF_TARGET_ID),
        "OOPIF mapping preserved on page session replacement",
      );

      // 4. Target.detachedFromTarget on page session prunes that session's entries while keeping OOPIF.
      tab.setFrameSession({
        frameId: "F-PAGE-2",
        sessionId: REPLACEMENT_SESSION_ID,
        targetId: PAGE_TARGET_ID,
        isOopif: false,
        url: "http://127.0.0.1:8080/page2",
      });
      fake.emit({
        method: "Target.detachedFromTarget",
        params: { sessionId: REPLACEMENT_SESSION_ID, targetId: PAGE_TARGET_ID },
      });
      await until(
        () => tab.getFrameSession("F-PAGE-2") === undefined,
        "page detach pruned detached page session entries",
      );
      assert.ok(
        tab.getFrameSession(OOPIF_TARGET_ID),
        "OOPIF mapping preserved on page session detach",
      );

      // 5. Re-attaching an existing tab via attachAndEnableNow clears all stale frameSessions entries.
      await cdp.sessionCommand(PAGE_TARGET_ID, "Page.getFrameTree");
      assert.equal(
        tab.frameSessions.size,
        0,
        "attachAndEnableNow re-attach must clear stale frameSessions",
      );
    } finally {
      cdp.disconnect();
      await fake.close();
    }
  });

  it("fans out network routes and offline emulation to existing and newly attached OOPIF sessions and captures child events, dialogs, and response bodies", async () => {
    const fake = await startFakeCdp();
    const tabManager = new TabStateManager();
    const cdp = new CdpConnection("127.0.0.1", fake.port, tabManager, undefined, {
      autoReconnect: false,
      autoDialog: false,
      attachEnableTimeoutMs: 200,
      commandTimeoutMs: 2000,
    });

    const LATE_OOPIF_TARGET = "oopif-target-late";
    const LATE_OOPIF_SESSION = "session-oopif-late";

    fake.setHandler((sessionId, method, params) => {
      if (method === "Network.getResponseBody") {
        if (sessionId === PAGE_SESSION_ID && params?.requestId === "shared-req-1") {
          return { body: '{"source":"main"}', base64Encoded: false };
        }
        if (sessionId === OOPIF_SESSION_ID && params?.requestId === "shared-req-1") {
          return { body: '{"source":"oopif"}', base64Encoded: false };
        }
      }
      return undefined;
    });

    try {
      await cdp.connect();
      await cdp.attachAndEnable(PAGE_TARGET_ID);
      const tab = tabManager.getTab(PAGE_TARGET_ID)!;

      // Attach first OOPIF child session.
      fake.emit({
        sessionId: PAGE_SESSION_ID,
        method: "Target.attachedToTarget",
        params: {
          sessionId: OOPIF_SESSION_ID,
          targetInfo: {
            targetId: OOPIF_TARGET_ID,
            type: "iframe",
            title: "Payment Frame",
            url: "https://pay.example/checkout",
          },
          waitingForDebugger: false,
        },
      });
      await until(
        () =>
          fake.sessionCalls.some(
            (c) => c.sessionId === OOPIF_SESSION_ID && c.method === "Network.enable",
          ),
        "OOPIF child Network.enable",
      );

      // 1. Install a network route -> fans out Fetch.enable to both main and existing OOPIF.
      const routeRes = await dispatchRequest(cdp, {
        method: "network",
        action: "route",
        url: "*/api/pay*",
        routeOptions: { body: '{"mocked":true}' },
        tabId: tab.shortId,
      });
      assert.equal(routeRes.error, undefined);
      assert.ok(
        fake.sessionCalls.some(
          (c) => c.sessionId === PAGE_SESSION_ID && c.method === "Fetch.enable",
        ),
        "main session should receive Fetch.enable",
      );
      assert.ok(
        fake.sessionCalls.some(
          (c) => c.sessionId === OOPIF_SESSION_ID && c.method === "Fetch.enable",
        ),
        "existing OOPIF session should receive Fetch.enable",
      );

      // 2. Toggle offline mode -> fans out Network.emulateNetworkConditions to both main and OOPIF.
      const offRes = await dispatchRequest(cdp, {
        method: "network",
        action: "offline",
        offline: true,
        tabId: tab.shortId,
      });
      assert.equal(offRes.error, undefined);
      assert.equal(tab.offline, true);
      assert.ok(
        fake.sessionCalls.some(
          (c) =>
            c.sessionId === OOPIF_SESSION_ID &&
            c.method === "Network.emulateNetworkConditions" &&
            c.params?.offline === true,
        ),
        "existing OOPIF session should receive offline emulation",
      );

      // 3. Newly attached OOPIF inherits active networkRoutes and offline state.
      fake.emit({
        sessionId: PAGE_SESSION_ID,
        method: "Target.attachedToTarget",
        params: {
          sessionId: LATE_OOPIF_SESSION,
          targetInfo: {
            targetId: LATE_OOPIF_TARGET,
            type: "iframe",
            title: "Late Frame",
            url: "https://late.example/frame",
          },
          waitingForDebugger: false,
        },
      });
      await until(
        () =>
          fake.sessionCalls.some(
            (c) => c.sessionId === LATE_OOPIF_SESSION && c.method === "Fetch.enable",
          ) &&
          fake.sessionCalls.some(
            (c) =>
              c.sessionId === LATE_OOPIF_SESSION &&
              c.method === "Network.emulateNetworkConditions" &&
              c.params?.offline === true,
          ),
        "newly attached OOPIF to inherit active routes and offline state",
      );

      // 4. Unroute fans out Fetch.disable to main and all OOPIF sessions.
      const unrouteRes = await dispatchRequest(cdp, {
        method: "network",
        action: "unroute",
        tabId: tab.shortId,
      });
      assert.equal(unrouteRes.error, undefined);
      assert.ok(
        fake.sessionCalls.some(
          (c) => c.sessionId === OOPIF_SESSION_ID && c.method === "Fetch.disable",
        ),
        "OOPIF session should receive Fetch.disable on unroute",
      );
      assert.ok(
        fake.sessionCalls.some(
          (c) => c.sessionId === LATE_OOPIF_SESSION && c.method === "Fetch.disable",
        ),
        "late OOPIF session should receive Fetch.disable on unroute",
      );

      // 5. Parent and child emit identical requestId ("shared-req-1") without colliding,
      // and --with-body fetches each body from its owning session.
      fake.emit({
        sessionId: PAGE_SESSION_ID,
        method: "Network.requestWillBeSent",
        params: {
          requestId: "shared-req-1",
          request: { url: "https://top.example/api/main", method: "GET" },
          type: "Fetch",
          timestamp: 1,
        },
      });
      fake.emit({
        sessionId: OOPIF_SESSION_ID,
        method: "Network.requestWillBeSent",
        params: {
          requestId: "shared-req-1",
          request: { url: "https://pay.example/api/child", method: "POST" },
          type: "Fetch",
          timestamp: 2,
        },
      });
      fake.emit({
        sessionId: PAGE_SESSION_ID,
        method: "Network.responseReceived",
        params: {
          requestId: "shared-req-1",
          response: { status: 200, statusText: "OK", mimeType: "application/json" },
        },
      });
      fake.emit({
        sessionId: OOPIF_SESSION_ID,
        method: "Network.responseReceived",
        params: {
          requestId: "shared-req-1",
          response: { status: 201, statusText: "Created", mimeType: "application/json" },
        },
      });
      fake.emit({
        sessionId: PAGE_SESSION_ID,
        method: "Network.loadingFinished",
        params: { requestId: "shared-req-1" },
      });
      fake.emit({
        sessionId: OOPIF_SESSION_ID,
        method: "Network.loadingFinished",
        params: { requestId: "shared-req-1" },
      });

      // 6. Child console log, JS error, and dialog events are captured on parent tab.
      fake.emit({
        sessionId: OOPIF_SESSION_ID,
        method: "Runtime.consoleAPICalled",
        params: {
          type: "warning",
          args: [{ value: "oopif warning message" }],
          timestamp: 3,
        },
      });
      fake.emit({
        sessionId: OOPIF_SESSION_ID,
        method: "Runtime.exceptionThrown",
        params: {
          exceptionDetails: {
            text: "Uncaught Error: oopif boom",
            url: "https://pay.example/app.js",
            lineNumber: 12,
            columnNumber: 4,
          },
        },
      });
      fake.emit({
        sessionId: OOPIF_SESSION_ID,
        method: "Page.javascriptDialogOpening",
        params: { type: "confirm", message: "confirm from oopif?" },
      });

      await until(
        () =>
          tab.networkRequests.size === 2 &&
          tab.consoleMessages.size === 1 &&
          tab.jsErrors.size === 1 &&
          tab.pendingDialog !== null,
        "child network, console, error, and dialog events to be recorded",
      );

      const reqsRes = await dispatchRequest(cdp, {
        method: "network",
        action: "requests",
        withBody: true,
        tabId: tab.shortId,
      });
      assert.equal(reqsRes.error, undefined);
      const mainReq = reqsRes.result?.networkRequests?.find((r) => r.url.includes("/api/main"));
      const childReq = reqsRes.result?.networkRequests?.find((r) => r.url.includes("/api/child"));
      assert.equal(mainReq?.status, 200);
      assert.equal(mainReq?.responseBody, '{"source":"main"}');
      assert.equal(childReq?.status, 201);
      assert.equal(childReq?.responseBody, '{"source":"oopif"}');

      const consoleRes = await dispatchRequest(cdp, { method: "console", tabId: tab.shortId });
      assert.equal(consoleRes.result?.consoleMessages?.[0]?.type, "warn");
      assert.equal(consoleRes.result?.consoleMessages?.[0]?.text, "oopif warning message");

      const errRes = await dispatchRequest(cdp, { method: "errors", tabId: tab.shortId });
      assert.equal(errRes.result?.jsErrors?.[0]?.message, "Uncaught Error: oopif boom");

      // 7. Answering the dialog sends Page.handleJavaScriptDialog to the owning OOPIF session.
      const dialogRes = await dispatchRequest(cdp, {
        method: "dialog",
        dialogResponse: "accept",
        tabId: tab.shortId,
      });
      assert.equal(dialogRes.error, undefined);
      assert.equal(dialogRes.result?.dialogInfo?.handled, true);
      assert.ok(
        fake.sessionCalls.some(
          (c) =>
            c.sessionId === OOPIF_SESSION_ID &&
            c.method === "Page.handleJavaScriptDialog" &&
            c.params?.accept === true,
        ),
        "Page.handleJavaScriptDialog must target the owning OOPIF session",
      );
    } finally {
      cdp.disconnect();
      await fake.close();
    }
  });
});
