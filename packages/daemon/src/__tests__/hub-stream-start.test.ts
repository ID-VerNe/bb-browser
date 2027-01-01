import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { HubBridge, STREAM_COMMANDS } from "../hub-bridge.js";
import type { CdpConnection } from "../cdp-connection.js";

interface FakeCdp {
  connected: boolean;
  host: string;
  port: number;
  currentTargetId: string | null;
  tabManager: {
    resolveShortId(shortId: string): string | undefined;
    getShortId?(targetId: string): string;
  };
  waitForCommandWindow(): Promise<void>;
  getTargets(): Promise<Array<{ id: string; type: string; url: string; title: string }>>;
}

function makeBridge(cdp: FakeCdp): {
  resolveStreamStartCdpUrl(input: Record<string, unknown>): Promise<string>;
  resolveStreamStartTarget(input: Record<string, unknown>): Promise<{ cdpUrl: string; tab: string }>;
} {
  const bridge = new HubBridge({
    hubUrl: "https://127.0.0.1:1/none",
    cdp: cdp as unknown as CdpConnection,
  });
  return bridge as unknown as {
    resolveStreamStartCdpUrl(input: Record<string, unknown>): Promise<string>;
    resolveStreamStartTarget(input: Record<string, unknown>): Promise<{ cdpUrl: string; tab: string }>;
  };
}

describe("stream.start tab targeting", () => {
  it("publishes stream.status with an optional prepare boolean property", () => {
    const statusCmd = STREAM_COMMANDS.find((cmd) => cmd.name === "stream.status");
    assert.ok(statusCmd, "stream.status command must be registered");
    const schema = JSON.parse(statusCmd.inputSchema) as {
      type: string;
      properties?: Record<string, { type: string; description?: string }>;
      required?: string[];
      additionalProperties?: boolean;
    };
    assert.equal(schema.type, "object");
    assert.equal(schema.properties?.prepare?.type, "boolean");
    assert.ok(!schema.required?.includes("prepare"), "prepare must be optional");
    assert.equal(schema.additionalProperties, true);
  });

  it("publishes an optional tab property in stream.start inputSchema", () => {
    const startCmd = STREAM_COMMANDS.find((cmd) => cmd.name === "stream.start");
    assert.ok(startCmd, "stream.start command must be registered");
    const schema = JSON.parse(startCmd.inputSchema) as {
      type: string;
      properties?: Record<string, { type: string; description?: string }>;
      required?: string[];
      additionalProperties?: boolean;
    };
    assert.equal(schema.type, "object");
    assert.equal(schema.properties?.tab?.type, "string");
    assert.ok(!schema.required?.includes("tab"), "tab must remain optional for backward compatibility");
    assert.equal(schema.additionalProperties, true);
  });

  it("resolves the requested tab via getTabCdpUrl when tab is provided", async () => {
    const fakeCdp: FakeCdp = {
      connected: true,
      host: "127.0.0.1",
      port: 9222,
      currentTargetId: "TARGET_DEFAULT",
      tabManager: {
        resolveShortId: (ref) => (ref === "b2c3" ? "TARGET_SECOND" : undefined),
      },
      waitForCommandWindow: async () => {},
      getTargets: async () => [
        { id: "TARGET_DEFAULT", type: "page", url: "https://example.com/1", title: "Tab 1" },
        { id: "TARGET_SECOND", type: "page", url: "https://example.com/2", title: "Tab 2" },
      ],
    };

    const internals = makeBridge(fakeCdp);
    const url = await internals.resolveStreamStartCdpUrl({ tab: "b2c3" });
    assert.equal(url, "ws://127.0.0.1:9222/devtools/page/TARGET_SECOND");
  });

  it("falls back to getCurrentTabCdpUrl when tab is omitted or blank", async () => {
    const fakeCdp: FakeCdp = {
      connected: true,
      host: "127.0.0.1",
      port: 9222,
      currentTargetId: "TARGET_DEFAULT",
      tabManager: {
        resolveShortId: () => undefined,
      },
      waitForCommandWindow: async () => {},
      getTargets: async () => [
        { id: "TARGET_DEFAULT", type: "page", url: "https://example.com/1", title: "Tab 1" },
        { id: "TARGET_SECOND", type: "page", url: "https://example.com/2", title: "Tab 2" },
      ],
    };

    const internals = makeBridge(fakeCdp);
    assert.equal(
      await internals.resolveStreamStartCdpUrl({}),
      "ws://127.0.0.1:9222/devtools/page/TARGET_DEFAULT",
    );
    assert.equal(
      await internals.resolveStreamStartCdpUrl({ tab: "   " }),
      "ws://127.0.0.1:9222/devtools/page/TARGET_DEFAULT",
    );
  });

  it("falls back to current open tab when a stale/unknown tab is requested and returns resolved tab ID", async () => {
    const fakeCdp: FakeCdp = {
      connected: true,
      host: "127.0.0.1",
      port: 9222,
      currentTargetId: "TARGET_DEFAULT",
      tabManager: {
        resolveShortId: () => undefined,
        getShortId: (targetId) => (targetId === "TARGET_DEFAULT" ? "a1b2" : targetId.slice(0, 4)),
      },
      waitForCommandWindow: async () => {},
      getTargets: async () => [
        { id: "TARGET_DEFAULT", type: "page", url: "https://example.com/1", title: "Tab 1" },
      ],
    };

    const internals = makeBridge(fakeCdp);
    const resolved = await internals.resolveStreamStartTarget({ tab: "missing" });
    assert.equal(resolved.cdpUrl, "ws://127.0.0.1:9222/devtools/page/TARGET_DEFAULT");
    assert.equal(resolved.tab, "a1b2");
  });

  it("throws DaemonError with tab_not_found when no page target exists", async () => {
    const fakeCdp: FakeCdp = {
      connected: true,
      host: "127.0.0.1",
      port: 9222,
      currentTargetId: null,
      tabManager: {
        resolveShortId: () => undefined,
        getShortId: (targetId) => targetId.slice(0, 4),
      },
      waitForCommandWindow: async () => {},
      getTargets: async () => [],
    };

    const internals = makeBridge(fakeCdp);
    await assert.rejects(
      () => internals.resolveStreamStartCdpUrl({ tab: "missing" }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal((err as { code?: string }).code, "tab_not_found");
        return true;
      },
    );
  });
});
