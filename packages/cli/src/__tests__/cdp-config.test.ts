/**
 * #295 CLI-side endpoint resolution.
 * getConfiguredCdpEndpoint is pure (no network).
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { getConfiguredCdpEndpoint } from "../cdp-discovery.js";

const savedUrl = process.env.BB_BROWSER_CDP_URL;

afterEach(() => {
  if (savedUrl === undefined) delete process.env.BB_BROWSER_CDP_URL;
  else process.env.BB_BROWSER_CDP_URL = savedUrl;
});

describe("getConfiguredCdpEndpoint", () => {
  it("uses explicit host/port and preserves a websocket URL", () => {
    process.env.BB_BROWSER_CDP_URL = undefined;
    const target = getConfiguredCdpEndpoint({
      host: "10.0.0.9",
      port: 9333,
    });
    assert.deepEqual(target, { host: "10.0.0.9", port: 9333 });
  });

  it("parses BB_BROWSER_CDP_URL host/port/ws", () => {
    process.env.BB_BROWSER_CDP_URL = "ws://192.168.1.5:9223/devtools/browser/x";
    const target = getConfiguredCdpEndpoint({});
    assert.equal(target.host, "192.168.1.5");
    assert.equal(target.port, 9223);
    assert.equal(
      target.browserWebSocketUrl,
      "ws://192.168.1.5:9223/devtools/browser/x",
    );
  });

  it("ignores a malformed env URL without throwing", () => {
    process.env.BB_BROWSER_CDP_URL = "not a url";
    const target = getConfiguredCdpEndpoint({ host: "127.0.0.1" });
    assert.equal(target.host, "127.0.0.1");
    assert.equal(target.browserWebSocketUrl, undefined);
  });

  it("does not invent a port when none is configured", () => {
    process.env.BB_BROWSER_CDP_URL = undefined;
    const target = getConfiguredCdpEndpoint({ host: "127.0.0.1" });
    assert.equal(target.host, "127.0.0.1");
    assert.equal(target.port, undefined);
  });
});
