/**
 * Daemon profile CLI option parsing, ChromeManager launch flag forwarding, and
 * ManagedChromeSupervisor profile wiring tests.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { ChildProcess } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { parseOptions } from "../index.js";
import { createChromeManager } from "../chrome.js";
import { ManagedChromeSupervisor, buildChromeLaunchCommand } from "../chrome-supervisor.js";

function createFakeChild(): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
  (child as unknown as { pid: number }).pid = 12345;
  (child as unknown as { killed: boolean }).killed = false;
  (child as unknown as { exitCode: number | null }).exitCode = null;
  (child as unknown as { signalCode: NodeJS.Signals | null }).signalCode = null;
  child.kill = () => {
    (child as unknown as { killed: boolean }).killed = true;
    return true;
  };
  return child;
}

describe("daemon parseOptions() profile flags", () => {
  it("parses --user-data-dir, --profile-directory, --chrome-executable, --profile-key, and --snapshot-cleanup", () => {
    const opts = parseOptions(
      [
        "--cdp-port",
        "19222",
        "--user-data-dir",
        "/tmp/snapshots/chrome-profile-1",
        "--profile-directory",
        "Profile 1",
        "--chrome-executable",
        "/usr/bin/google-chrome",
        "--profile-key",
        "named:/home/alice/.config/google-chrome::Profile 1",
        "--snapshot-cleanup",
      ],
      {},
    );

    assert.equal(opts.cdpPort, 19222);
    assert.equal(opts.userDataDir, "/tmp/snapshots/chrome-profile-1");
    assert.equal(opts.profileDirectory, "Profile 1");
    assert.equal(opts.chromeExecutable, "/usr/bin/google-chrome");
    assert.equal(opts.profileKey, "named:/home/alice/.config/google-chrome::Profile 1");
    assert.equal(opts.snapshotCleanup, true);
  });

  it("defaults profile options to undefined/false when omitted", () => {
    const opts = parseOptions([], {});
    assert.equal(opts.userDataDir, undefined);
    assert.equal(opts.profileDirectory, undefined);
    assert.equal(opts.chromeExecutable, undefined);
    assert.equal(opts.profileKey, undefined);
    assert.equal(opts.snapshotCleanup, false);
  });
});

describe("ChromeManager.launch() profile support", () => {
  let tmpDir: string;
  let fakeBinary: string;
  let customProfileDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "bb-daemon-profile-"));
    fakeBinary = path.join(tmpDir, "fake-chrome");
    writeFileSync(fakeBinary, "#!/bin/sh\nexit 0\n", { encoding: "utf8", mode: 0o755 });
    customProfileDir = path.join(tmpDir, "custom-profile");
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("launches with --user-data-dir, --profile-directory, matching executable, and no --use-mock-keychain", () => {
    let spawnedBin = "";
    let spawnedArgs: string[] = [];

    const manager = createChromeManager({
      findSystemChrome: () => "/should/not/be/used",
      spawn: ((bin: string, args: readonly string[]) => {
        spawnedBin = bin;
        spawnedArgs = [...args];
        return createFakeChild();
      }) as typeof import("node:child_process").spawn,
    });

    manager.launch(19222, {
      userDataDir: customProfileDir,
      profileDirectory: "Profile 1",
      executablePath: fakeBinary,
    });

    assert.equal(spawnedBin, fakeBinary);
    assert.ok(spawnedArgs.includes("--remote-debugging-port=19222"));
    assert.ok(spawnedArgs.includes(`--user-data-dir=${customProfileDir}`));
    assert.ok(spawnedArgs.includes("--profile-directory=Profile 1"));
    assert.equal(
      spawnedArgs.includes("--use-mock-keychain"),
      false,
      "must omit --use-mock-keychain so OS keychain/DPAPI decryption works",
    );
    assert.equal(existsSync(customProfileDir), true);
  });

  it("forwards profileDirectory and executablePath through ManagedChromeSupervisor", async () => {
    const launchCalls: Array<{ port: number; options?: Record<string, unknown> }> = [];
    const fakeManager = {
      async ensureBinary() {
        return "/fallback/chrome";
      },
      launch(port: number, options?: Record<string, unknown>) {
        launchCalls.push({ port, options });
        return createFakeChild();
      },
      async waitForCdp() {},
    };

    const supervisor = new ManagedChromeSupervisor({
      manager: fakeManager,
      host: "127.0.0.1",
      port: 19222,
      userDataDir: customProfileDir,
      profileDirectory: "Profile 1",
      executablePath: fakeBinary,
      managed: true,
    });

    const binary = await supervisor.ensureBinary();
    assert.equal(binary, fakeBinary);

    const started = await supervisor.start();
    assert.equal(started, true);
    assert.equal(launchCalls.length, 1);
    assert.equal(launchCalls[0].options?.userDataDir, customProfileDir);
    assert.equal(launchCalls[0].options?.profileDirectory, "Profile 1");
    assert.equal(launchCalls[0].options?.executablePath, fakeBinary);
    assert.equal(supervisor.status.profileDirectory, "Profile 1");

    const cmd = buildChromeLaunchCommand({
      binaryPath: fakeBinary,
      port: 19222,
      userDataDir: customProfileDir,
      profileDirectory: "Profile 1",
      platform: "linux",
    });
    assert.match(cmd, /--profile-directory='Profile 1'/);

    supervisor.stop();
  });
});
