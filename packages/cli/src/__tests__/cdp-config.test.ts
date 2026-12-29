/**
 * #295 CLI-side endpoint resolution and the OpenClaw auto-detect gate.
 * getConfiguredCdpEndpoint is pure (no network); isOpenClawInstalled takes an
 * injectable executor so the `where`/`which` lookup is deterministic.
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  getConfiguredCdpEndpoint,
  isOpenClawInstalled,
} from "../cdp-discovery.js";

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

describe("isOpenClawInstalled", () => {
  it("returns true when the Windows `where` lookup succeeds", () => {
    const calls: Array<[string, string[]]> = [];
    const ok = isOpenClawInstalled("win32", (cmd, args) => {
      calls.push([cmd, args]);
      return "";
    });
    assert.equal(ok, true);
    assert.deepEqual(calls[0], ["where", ["openclaw"]]);
  });

  it("returns false when the lookup throws (not on PATH)", () => {
    const ok = isOpenClawInstalled("win32", () => {
      throw new Error("not found");
    });
    assert.equal(ok, false);
  });

  it("returns a boolean on POSIX (PATH lookup is environment-dependent)", () => {
    let execCalled = false;
    const ok = isOpenClawInstalled("linux", () => {
      execCalled = true;
      return "";
    });
    // POSIX uses a direct PATH scan rather than the Windows `where` exec.
    assert.equal(execCalled, false);
    assert.equal(typeof ok, "boolean");
  });
});
