/**
 * #88 acceptance: with no system browser, the manager must resolve the managed
 * Chrome for Testing install instead of failing — and a system browser must
 * still win when present.
 *
 * `BB_BROWSER_HOME` is set before importing the module (the install path is
 * derived at import time), and the system probe is injected so the host's real
 * Chrome cannot leak into either case.
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

type ChromeModule = typeof import("../chrome.js");

let home: string;
let chrome: ChromeModule;
let savedHome: string | undefined;

before(async () => {
  savedHome = process.env.BB_BROWSER_HOME;
  home = mkdtempSync(path.join(os.tmpdir(), "bb-chrome-ensure-"));
  process.env.BB_BROWSER_HOME = home;
  // Import after the env is redirected: BROWSER_DIR is a module-level constant.
  chrome = await import("../chrome.js");
});

after(() => {
  if (savedHome === undefined) delete process.env.BB_BROWSER_HOME;
  else process.env.BB_BROWSER_HOME = savedHome;
  rmSync(home, { recursive: true, force: true });
});

/** Place a fake managed install where `ensureBinary()` looks for it. */
function installFakeManagedChrome(): string {
  const platform = chrome.detectPlatform();
  assert.ok(platform, "this test needs a platform Chrome for Testing supports");

  const binary = path.join(home, "browser", `chrome-${platform}`, chrome.chromeBinaryName(platform));
  mkdirSync(path.dirname(binary), { recursive: true });
  writeFileSync(binary, "fake binary");
  writeFileSync(path.join(home, "browser", "version"), chrome.CHROME_VERSION);
  return binary;
}

describe("ensureBinary with no system browser (#88)", () => {
  it("uses the managed install instead of failing", async () => {
    const managed = installFakeManagedChrome();

    const manager = chrome.createChromeManager({ findSystemChrome: () => null });
    const resolved = await manager.ensureBinary();

    assert.equal(resolved, managed);
    assert.ok(existsSync(resolved));
  });

  it("still prefers a system browser when one is found", async () => {
    installFakeManagedChrome();
    const system = path.join(home, "system-chrome");

    const manager = chrome.createChromeManager({ findSystemChrome: () => system });
    const resolved = await manager.ensureBinary();

    assert.equal(resolved, system, "system Chrome must win over a managed install");
  });
});
