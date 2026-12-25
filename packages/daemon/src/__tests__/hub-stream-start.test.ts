import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { HubBridge } from "../hub-bridge.js";
import type { CdpConnection, CdpTargetInfo } from "../cdp-connection.js";

type FakeCdpOptions = {
  connected?: boolean;
  host?: string;
  port?: number;
  currentTargetId?: string;
  targets?: CdpTargetInfo[];
  createdTargetId?: string;
};

function makeFakeCdp(options: FakeCdpOptions = {}) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const cdp = {
    connected: options.connected ?? true,
    host: options.host ?? "127.0.0.1",
    port: options.port ?? 9222,
    currentTargetId: options.currentTargetId,
    async waitForCommandWindow() {
      calls.push({ method: "waitForCommandWindow", args: [] });
      cdp.connected = true;
    },
    async getTargets(): Promise<CdpTargetInfo[]> {
      calls.push({ method: "getTargets", args: [] });
      return options.targets ?? [];
    },
    async browserCommand<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
      calls.push({ method: "browserCommand", args: [method, params] });
      if (method === "Target.createTarget") {
        return { targetId: options.createdTargetId ?? "NEW_BLANK_TARGET" } as T;
      }
      throw new Error(`Unexpected browserCommand: ${method}`);
    },
    async attachAndEnable(targetId: string): Promise<string> {
      calls.push({ method: "attachAndEnable", args: [targetId] });
      return "session-1";
    },
  };
  return { cdp, calls };
}

function getCurrentTabCdpUrl(cdp: unknown): Promise<string> {
  const bridge = new HubBridge({
    hubUrl: "https://127.0.0.1:1/none",
    cdp: cdp as CdpConnection,
  });
  const internals = bridge as unknown as {
    getCurrentTabCdpUrl(): Promise<string>;
  };
  return internals.getCurrentTabCdpUrl();
}

describe("HubBridge.getCurrentTabCdpUrl zero-tab recovery", () => {
  it("creates and attaches a blank page target when zero page targets exist", async () => {
    const { cdp, calls } = makeFakeCdp({
      targets: [
        { id: "sw-1", type: "service_worker", title: "", url: "chrome-extension://abc/sw.js" },
      ],
      createdTargetId: "TARGET_BLANK_01",
    });

    const url = await getCurrentTabCdpUrl(cdp);

    assert.equal(url, "ws://127.0.0.1:9222/devtools/page/TARGET_BLANK_01");
    assert.equal(cdp.currentTargetId, "TARGET_BLANK_01");
    assert.deepEqual(calls, [
      { method: "getTargets", args: [] },
      {
        method: "browserCommand",
        args: ["Target.createTarget", { url: "about:blank", background: true }],
      },
      { method: "attachAndEnable", args: ["TARGET_BLANK_01"] },
    ]);
  });

  it("uses currentTargetId when it matches an open page target without creating a new tab", async () => {
    const { cdp, calls } = makeFakeCdp({
      currentTargetId: "PAGE_2",
      targets: [
        { id: "PAGE_1", type: "page", title: "First", url: "https://example.com/1" },
        { id: "PAGE_2", type: "page", title: "Second", url: "https://example.com/2" },
      ],
    });

    const url = await getCurrentTabCdpUrl(cdp);

    assert.equal(url, "ws://127.0.0.1:9222/devtools/page/PAGE_2");
    assert.deepEqual(calls, [{ method: "getTargets", args: [] }]);
  });

  it("falls back to the first page target when currentTargetId is stale", async () => {
    const { cdp, calls } = makeFakeCdp({
      currentTargetId: "CLOSED_PAGE",
      targets: [
        { id: "PAGE_1", type: "page", title: "First", url: "https://example.com/1" },
      ],
    });

    const url = await getCurrentTabCdpUrl(cdp);

    assert.equal(url, "ws://127.0.0.1:9222/devtools/page/PAGE_1");
    assert.deepEqual(calls, [{ method: "getTargets", args: [] }]);
  });

  it("waits for the CDP command window before creating a blank target when disconnected", async () => {
    const { cdp, calls } = makeFakeCdp({
      connected: false,
      targets: [],
      createdTargetId: "TARGET_AFTER_WAIT",
    });

    const url = await getCurrentTabCdpUrl(cdp);

    assert.equal(url, "ws://127.0.0.1:9222/devtools/page/TARGET_AFTER_WAIT");
    assert.equal(calls[0]?.method, "waitForCommandWindow");
    assert.equal(calls[1]?.method, "getTargets");
    assert.equal(calls[2]?.method, "browserCommand");
    assert.equal(calls[3]?.method, "attachAndEnable");
  });
});
