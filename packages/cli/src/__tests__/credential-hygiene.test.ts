/**
 * Regression tests for CLI child-process credential hygiene:
 * - ensureDaemon spawn args must not include --hub-token or Hub token values.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildDaemonSpawnSpec } from "../daemon-manager.js";

describe("buildDaemonSpawnSpec", () => {
  it("keeps BB_BROWSER_HUB_TOKEN in child env instead of placing --hub-token in argv", () => {
    const hubToken = "s3cr3t-hub-token-bb-123456";
    const spec = buildDaemonSpawnSpec(
      "/app/dist/daemon.js",
      { host: "127.0.0.1", port: 9222 },
      {
        PATH: "/usr/bin",
        BB_BROWSER_HUB_URL: "https://hub.example.com",
        BB_BROWSER_HUB_TOKEN: hubToken,
      },
    );

    assert.ok(spec.args.includes("--hub"));
    assert.ok(spec.args.includes("https://hub.example.com"));
    assert.ok(!spec.args.includes("--hub-token"), "daemon argv must not include --hub-token");
    assert.ok(!spec.args.includes(hubToken), "daemon argv must not contain hub token value");
    assert.equal(spec.env.BB_BROWSER_HUB_TOKEN, hubToken);
  });

  it("keeps PINIX_HUB_TOKEN and PINIX_TOKEN out of child argv", () => {
    const pinixHubToken = "s3cr3t-pinix-hub-789012";
    const pinixToken = "s3cr3t-pinix-345678";
    const spec = buildDaemonSpawnSpec(
      "/app/dist/daemon.js",
      { host: "127.0.0.1", port: 9222, browserWebSocketUrl: "ws://127.0.0.1:9222/devtools/browser/1" },
      {
        PINIX_HUB_URL: "https://pinix.example.com",
        PINIX_HUB_TOKEN: pinixHubToken,
        PINIX_TOKEN: pinixToken,
      },
    );

    assert.ok(spec.args.includes("--hub"));
    assert.ok(spec.args.includes("https://pinix.example.com"));
    assert.ok(spec.args.includes("--cdp-ws-url"));
    assert.ok(!spec.args.includes("--hub-token"));
    assert.ok(!spec.args.includes(pinixHubToken));
    assert.ok(!spec.args.includes(pinixToken));
    assert.equal(spec.env.PINIX_HUB_TOKEN, pinixHubToken);
    assert.equal(spec.env.PINIX_TOKEN, pinixToken);
  });
});
