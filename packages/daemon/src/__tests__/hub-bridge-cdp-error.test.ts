import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { HubBridge } from "../hub-bridge.js";
import type { CdpConnection } from "../cdp-connection.js";

describe("HubBridge CDP disconnect diagnostics", () => {
  function createDisconnectedBridge() {
    const unavailable = {
      context: "127.0.0.1:9222, reason: ECONNREFUSED",
      hint: "Managed Chrome exited; daemon is restarting it.",
      connectionState: "lost" as const,
      chromeState: "backoff" as const,
      launchCommand: 'chrome --remote-debugging-port=9222',
    };

    const cdp = {
      connected: false,
      host: "127.0.0.1",
      port: 9222,
      waitForCommandWindow: async () => {
        throw new Error("CDP wait timed out");
      },
      describeUnavailable: () => unavailable,
      getTargets: async () => [],
      tabManager: { resolveShortId: () => null },
    } as unknown as CdpConnection;

    const bridge = new HubBridge({
      hubUrl: "https://127.0.0.1:1/none",
      cdp,
    });

    const internals = bridge as unknown as {
      getCurrentTabCdpUrl(): Promise<string>;
      getTabCdpUrl(tabRef: string): Promise<string>;
      executeBrowserCommand(cmdName: string, input: Record<string, unknown>): Promise<unknown>;
    };

    return { internals, unavailable };
  }

  it("includes describeUnavailable() details when getCurrentTabCdpUrl() times out", async () => {
    const { internals, unavailable } = createDisconnectedBridge();
    await assert.rejects(
      () => internals.getCurrentTabCdpUrl(),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Chrome not connected \(CDP at 127\.0\.0\.1:9222, reason: ECONNREFUSED\)/);
        assert.ok(err.message.includes(unavailable.hint));
        assert.ok(err.message.includes(`Launch: ${unavailable.launchCommand}`));
        return true;
      },
    );
  });

  it("includes describeUnavailable() details when getTabCdpUrl() times out", async () => {
    const { internals, unavailable } = createDisconnectedBridge();
    await assert.rejects(
      () => internals.getTabCdpUrl("ab12"),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Chrome not connected/);
        assert.ok(err.message.includes(unavailable.hint));
        assert.ok(err.message.includes(`Launch: ${unavailable.launchCommand}`));
        return true;
      },
    );
  });

  it("includes describeUnavailable() details when executeBrowserCommand() times out", async () => {
    const { internals, unavailable } = createDisconnectedBridge();
    await assert.rejects(
      () => internals.executeBrowserCommand("tab_list", {}),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Chrome not connected/);
        assert.ok(err.message.includes(unavailable.hint));
        assert.ok(err.message.includes(`Launch: ${unavailable.launchCommand}`));
        return true;
      },
    );
  });
});
