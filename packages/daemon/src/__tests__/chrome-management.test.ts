/**
 * Chrome ownership unit tests (#83).
 *
 * The regression this guards: `main()` used to call `ensureBinary()` before any
 * reachability probe, so `--cdp-host <remote>` downloaded Chrome for Testing
 * and only then failed to connect. Managed Chrome is local-only by definition,
 * so a non-loopback host must opt out of ownership entirely.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { isLocalHost, shouldManageChrome } from "../chrome-management.js";

describe("isLocalHost", () => {
  it("accepts every loopback spelling", () => {
    for (const host of ["127.0.0.1", "localhost", "::1", "[::1]"]) {
      assert.equal(isLocalHost(host), true, host);
    }
  });

  it("rejects remote and ambiguous hosts", () => {
    for (const host of ["192.168.1.10", "172.20.144.1", "0.0.0.0", "example.com", "127.0.0.2"]) {
      assert.equal(isLocalHost(host), false, host);
    }
  });
});

describe("shouldManageChrome", () => {
  it("owns Chrome in the default local setup", () => {
    assert.equal(shouldManageChrome({ noChrome: false, cdpHost: "127.0.0.1" }), true);
  });

  it("steps back for --no-chrome", () => {
    assert.equal(shouldManageChrome({ noChrome: true, cdpHost: "127.0.0.1" }), false);
  });

  it("steps back when --cdp-ws-url names an external browser", () => {
    assert.equal(
      shouldManageChrome({ noChrome: false, cdpWsUrl: "ws://127.0.0.1:9222/devtools/browser/x", cdpHost: "127.0.0.1" }),
      false,
    );
  });

  it("steps back for a non-loopback --cdp-host (the #83 case)", () => {
    assert.equal(shouldManageChrome({ noChrome: false, cdpHost: "172.20.144.1" }), false);
  });
});
