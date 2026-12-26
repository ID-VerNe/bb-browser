/**
 * Verify Chrome sandbox launch behavior and Docker hardening invariants:
 *   - `createChromeManager().launch()` omits `--no-sandbox` by default.
 *   - `createChromeManager().launch()` includes `--no-sandbox` and logs a
 *     warning only when `BB_CHROME_NO_SANDBOX=1` is explicitly set.
 *   - `Dockerfile` runs as a non-root user and uses xauth-backed `Xvfb`
 *     without `-ac`.
 */

import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChildProcess, SpawnOptions } from "node:child_process";

type ChromeModule = typeof import("../chrome.js");

let home: string;
let fakeChrome: string;
let chrome: ChromeModule;
let savedHome: string | undefined;
let savedNoSandbox: string | undefined;

function createFakeChild(): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
  child.stderr = new EventEmitter() as ChildProcess["stderr"];
  child.stdout = new EventEmitter() as ChildProcess["stdout"];
  return child;
}

before(async () => {
  savedHome = process.env.BB_BROWSER_HOME;
  savedNoSandbox = process.env.BB_CHROME_NO_SANDBOX;
  home = mkdtempSync(path.join(os.tmpdir(), "bb-chrome-sandbox-"));
  fakeChrome = path.join(home, "fake-chrome");
  writeFileSync(fakeChrome, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  process.env.BB_BROWSER_HOME = home;
  chrome = await import("../chrome.js");
});

after(() => {
  if (savedHome === undefined) delete process.env.BB_BROWSER_HOME;
  else process.env.BB_BROWSER_HOME = savedHome;
  if (savedNoSandbox === undefined) delete process.env.BB_CHROME_NO_SANDBOX;
  else process.env.BB_CHROME_NO_SANDBOX = savedNoSandbox;
  rmSync(home, { recursive: true, force: true });
});

describe("createChromeManager().launch() sandbox gating", () => {
  const originalConsoleError = console.error;
  let logs: string[];

  beforeEach(() => {
    delete process.env.BB_CHROME_NO_SANDBOX;
    logs = [];
    console.error = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
  });

  afterEach(() => {
    console.error = originalConsoleError;
    delete process.env.BB_CHROME_NO_SANDBOX;
  });

  function launchAndCaptureArgs(): string[] {
    let capturedArgs: string[] | undefined;
    const manager = chrome.createChromeManager({
      findSystemChrome: () => fakeChrome,
      spawn: ((_cmd: string, args?: readonly string[], _opts?: SpawnOptions) => {
        capturedArgs = args ? [...args] : [];
        return createFakeChild();
      }) as typeof import("node:child_process").spawn,
    });

    manager.launch(9333, { userDataDir: path.join(home, "profile") });
    assert.ok(capturedArgs, "spawn should have been called");
    return capturedArgs;
  }

  it("omits --no-sandbox by default", () => {
    const args = launchAndCaptureArgs();

    assert.equal(args.includes("--no-sandbox"), false);
    assert.equal(args.at(-1), "about:blank");
    assert.equal(
      logs.some((line) => line.includes("BB_CHROME_NO_SANDBOX")),
      false,
      "should not log sandbox warning when sandbox is enabled",
    );
  });

  it("ignores non-'1' values of BB_CHROME_NO_SANDBOX", () => {
    for (const val of ["", "0", "false", "true", "yes"]) {
      process.env.BB_CHROME_NO_SANDBOX = val;
      const args = launchAndCaptureArgs();
      assert.equal(args.includes("--no-sandbox"), false, `unexpected --no-sandbox for "${val}"`);
    }
  });

  it("includes --no-sandbox and logs a warning when BB_CHROME_NO_SANDBOX=1", () => {
    process.env.BB_CHROME_NO_SANDBOX = "1";
    const args = launchAndCaptureArgs();

    assert.equal(args.includes("--no-sandbox"), true);
    assert.ok(
      args.indexOf("--no-sandbox") < args.indexOf("about:blank"),
      "--no-sandbox flag must precede the initial URL",
    );
    assert.equal(
      logs.some((line) => line.includes("WARNING") && line.includes("BB_CHROME_NO_SANDBOX=1")),
      true,
      "should log a warning when sandbox is disabled",
    );
  });
});

describe("managed Chrome profile path and visible-by-default launch", () => {
  let savedOffscreen: string | undefined;
  let savedBackground: string | undefined;

  beforeEach(() => {
    savedOffscreen = process.env.BB_CHROME_OFFSCREEN;
    savedBackground = process.env.BB_BROWSER_BACKGROUND;
    delete process.env.BB_CHROME_OFFSCREEN;
    delete process.env.BB_BROWSER_BACKGROUND;
  });

  afterEach(() => {
    if (savedOffscreen === undefined) delete process.env.BB_CHROME_OFFSCREEN;
    else process.env.BB_CHROME_OFFSCREEN = savedOffscreen;
    if (savedBackground === undefined) delete process.env.BB_BROWSER_BACKGROUND;
    else process.env.BB_BROWSER_BACKGROUND = savedBackground;
  });

  it("unifies defaultChromeUserDataDir() under <BB_BROWSER_HOME>/browser/user-data", () => {
    assert.equal(chrome.defaultChromeUserDataDir(), path.join(home, "browser", "user-data"));
  });

  it("launches visibly by default without off-screen position or windowsHide", () => {
    let capturedArgs: string[] = [];
    let capturedOpts: SpawnOptions | undefined;
    const manager = chrome.createChromeManager({
      findSystemChrome: () => fakeChrome,
      spawn: ((_cmd: string, args?: readonly string[], opts?: SpawnOptions) => {
        capturedArgs = args ? [...args] : [];
        capturedOpts = opts;
        return createFakeChild();
      }) as typeof import("node:child_process").spawn,
    });

    manager.launch(9333, { userDataDir: path.join(home, "profile") });
    assert.equal(capturedArgs.includes("--window-position=-3200,-3200"), false);
    assert.equal(capturedOpts?.windowsHide, undefined);
  });

  it("gates --window-position=-3200,-3200 and windowsHide behind offscreen option or env", () => {
    const capture = (launchOpts?: { offscreen?: boolean }) => {
      let capturedArgs: string[] = [];
      let capturedOpts: SpawnOptions | undefined;
      const manager = chrome.createChromeManager({
        findSystemChrome: () => fakeChrome,
        spawn: ((_cmd: string, args?: readonly string[], opts?: SpawnOptions) => {
          capturedArgs = args ? [...args] : [];
          capturedOpts = opts;
          return createFakeChild();
        }) as typeof import("node:child_process").spawn,
      });
      manager.launch(9333, { userDataDir: path.join(home, "profile"), ...launchOpts });
      return { capturedArgs, capturedOpts };
    };

    const byOption = capture({ offscreen: true });
    assert.equal(byOption.capturedArgs.includes("--window-position=-3200,-3200"), true);
    assert.equal(byOption.capturedOpts?.windowsHide, true);

    process.env.BB_CHROME_OFFSCREEN = "1";
    const byOffscreenEnv = capture();
    assert.equal(byOffscreenEnv.capturedArgs.includes("--window-position=-3200,-3200"), true);
    assert.equal(byOffscreenEnv.capturedOpts?.windowsHide, true);
    delete process.env.BB_CHROME_OFFSCREEN;

    process.env.BB_BROWSER_BACKGROUND = "1";
    const byBgEnv = capture();
    assert.equal(byBgEnv.capturedArgs.includes("--window-position=-3200,-3200"), true);
    assert.equal(byBgEnv.capturedOpts?.windowsHide, true);
  });
});

describe("Dockerfile hardening invariants", () => {
  const dockerfilePath = path.resolve(import.meta.dirname, "../../../../Dockerfile");
  const dockerfile = readFileSync(dockerfilePath, "utf8");

  it("switches to a non-root USER before ENTRYPOINT", () => {
    const userIndex = dockerfile.search(/^\s*USER\s+(?!root\b)\S+/m);
    const entrypointIndex = dockerfile.search(/^\s*ENTRYPOINT\s+\[/m);
    assert.ok(userIndex !== -1, "Dockerfile must define a non-root USER directive");
    assert.ok(entrypointIndex !== -1, "Dockerfile must define an ENTRYPOINT directive");
    assert.ok(userIndex < entrypointIndex, "USER directive must precede ENTRYPOINT");
  });

  it("installs xauth and runs Xvfb with -auth instead of -ac", () => {
    assert.match(dockerfile, /\bxauth\b/);
    assert.match(dockerfile, /\bXvfb\b.*-auth\b/);
    assert.doesNotMatch(dockerfile, /\bXvfb\b[^\n]*\s-ac(\s|$)/);
  });
});
