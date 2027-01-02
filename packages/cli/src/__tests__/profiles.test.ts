/**
 * CLI `profiles` command, `--profile` flag parsing, `discoverCdpPort()` bypass
 * rules, and daemon profile mismatch detection tests.
 */

import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BUILD_VERSION, type DiscoveredChromeProfile } from "@bb-browser/shared";
import { profilesCommand, formatProfilesTable } from "../commands/profiles.js";
import { parseArgs } from "../parse-args.js";
import { discoverCdpPort } from "../cdp-discovery.js";
import {
  assertDaemonLaunchConfigMatch,
  buildDaemonSpawnSpec,
  canUseFileWarmPath,
  hasCdpEndpointMoved,
  resetDaemonCacheForTests,
  setDefaultProfileOptions,
} from "../daemon-manager.js";

const SAMPLE_PROFILES: DiscoveredChromeProfile[] = [
  {
    browser: "Google Chrome",
    browserId: "chrome",
    name: "Work",
    directory: "Profile 1",
    userDataDir: "/home/alice/.config/google-chrome",
    profileDir: "/home/alice/.config/google-chrome/Profile 1",
    executablePath: "/usr/bin/google-chrome",
  },
  {
    browser: "Brave Browser",
    browserId: "brave",
    name: "Default",
    directory: "Default",
    userDataDir: "/home/alice/.config/BraveSoftware/Brave-Browser",
    profileDir: "/home/alice/.config/BraveSoftware/Brave-Browser/Default",
    executablePath: "/usr/bin/brave-browser",
  },
];

describe("profilesCommand", () => {
  it("prints a readable table of discovered profiles", async () => {
    const output: string[] = [];
    await profilesCommand({
      discover: () => SAMPLE_PROFILES,
      log: (line) => output.push(line),
    });

    const rendered = output.join("\n");
    assert.match(rendered, /浏览器/);
    assert.match(rendered, /Google Chrome/);
    assert.match(rendered, /Work/);
    assert.match(rendered, /Profile 1/);
    assert.match(rendered, /chrome:Work/);
    assert.match(rendered, /Brave Browser/);
  });

  it("prints structured JSON under --json", async () => {
    const output: string[] = [];
    await profilesCommand({
      json: true,
      discover: () => SAMPLE_PROFILES,
      log: (line) => output.push(line),
    });

    const parsed = JSON.parse(output.join("\n")) as { profiles: DiscoveredChromeProfile[] };
    assert.equal(parsed.profiles.length, 2);
    assert.equal(parsed.profiles[0].name, "Work");
    assert.equal(parsed.profiles[0].directory, "Profile 1");
    assert.equal(parsed.profiles[1].browserId, "brave");
  });

  it("renders a helpful empty message when no profiles are found", () => {
    const renderedZh = formatProfilesTable([], "zh-CN");
    assert.match(renderedZh, /未找到本地 Chromium 配置文件/);
    assert.match(renderedZh, /--profile <path>/);

    const renderedEn = formatProfilesTable([], "en");
    assert.match(renderedEn, /No local Chromium profiles found/);
    assert.match(renderedEn, /--profile <path>/);
  });
});

describe("--profile argument parsing", () => {
  it("parses --profile <value> and --profile=<value>", () => {
    const a = parseArgs(["node", "bb-browser", "open", "https://example.com", "--profile", "Work"]);
    assert.equal(a.command, "open");
    assert.equal(a.flags.profile, "Work");
    assert.deepEqual(a.args, ["https://example.com"]);

    const b = parseArgs(["node", "bb-browser", "--profile=~/.bb-profiles/staging", "open"]);
    assert.equal(b.command, "open");
    assert.equal(b.flags.profile, "~/.bb-profiles/staging");
  });
});

describe("discoverCdpPort() profile bypass rules", () => {
  const originalActivePortEnv = process.env.BB_BROWSER_DEVTOOLS_ACTIVE_PORT_FILE;
  let tmpDir: string | null = null;

  afterEach(() => {
    if (originalActivePortEnv === undefined) {
      delete process.env.BB_BROWSER_DEVTOOLS_ACTIVE_PORT_FILE;
    } else {
      process.env.BB_BROWSER_DEVTOOLS_ACTIVE_PORT_FILE = originalActivePortEnv;
    }
    if (tmpDir) {
      rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = null;
    }
  });

  it("bypasses default port 9222 and personal DevToolsActivePort when profile is set", async () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "bb-profile-cdp-"));
    const fakeActivePort = path.join(tmpDir, "DevToolsActivePort");
    writeFileSync(fakeActivePort, "9222\n/devtools/browser/fake-guid", "utf8");
    process.env.BB_BROWSER_DEVTOOLS_ACTIVE_PORT_FILE = fakeActivePort;

    let probedDefaultPort = false;
    let launchCalled = false;

    const endpoint = await discoverCdpPort({
      profile: "Work",
      probeDefaultPort: async () => {
        probedDefaultPort = true;
        return true;
      },
      launchBrowser: async () => {
        launchCalled = true;
        return { host: "127.0.0.1", port: 19222 };
      },
    });

    assert.equal(probedDefaultPort, false, "must bypass default 9222 probe when --profile is set");
    assert.equal(launchCalled, true, "must go directly to launchBrowser when --profile is set");
    assert.deepEqual(endpoint, { host: "127.0.0.1", port: 19222 });
  });

  it("rejects --profile combined with non-loopback --cdp-host", async () => {
    await assert.rejects(
      () =>
        discoverCdpPort({
          profile: "Work",
          host: "192.168.1.50",
          launchBrowser: async () => null,
        }),
      /--profile cannot be combined with non-loopback --cdp-host/,
    );
  });
});

describe("daemon profile mismatch detection & spawn spec", () => {
  afterEach(() => {
    resetDaemonCacheForTests();
  });

  it("inherits active profile when omitted and detects explicit profile conflicts", () => {
    const cdp = { host: "127.0.0.1", port: 9222 };
    const defaultInfo = { cdpHost: "127.0.0.1", cdpPort: 9222 };
    const workInfo = {
      cdpHost: "127.0.0.1",
      cdpPort: 9222,
      profileKey: "named:/home/alice/.config/google-chrome::Profile 1",
    };

    assert.equal(hasCdpEndpointMoved(defaultInfo, cdp, undefined), false);
    assert.equal(
      hasCdpEndpointMoved(defaultInfo, cdp, "named:/home/alice/.config/google-chrome::Profile 1"),
      true,
    );
    assert.equal(
      hasCdpEndpointMoved(workInfo, cdp, "named:/home/alice/.config/google-chrome::Profile 1"),
      false,
    );
    assert.equal(
      hasCdpEndpointMoved(workInfo, cdp, "path:/home/alice/.bb-profiles/staging"),
      true,
    );
    // Omitting --profile on follow-up commands inherits the running profile daemon.
    assert.equal(hasCdpEndpointMoved(workInfo, cdp, undefined), false);

    // Explicit profile conflict fails closed with recovery guidance.
    assert.doesNotThrow(() => assertDaemonLaunchConfigMatch(workInfo, undefined));
    assert.doesNotThrow(() =>
      assertDaemonLaunchConfigMatch(workInfo, "named:/home/alice/.config/google-chrome::Profile 1"),
    );
    assert.throws(
      () => assertDaemonLaunchConfigMatch(workInfo, "path:/home/alice/.bb-profiles/staging"),
      /running daemon has a different launch configuration[\s\S]*bb-browser daemon stop/,
    );
  });

  it("reuses warm path when --profile is omitted or matches, and blocks on explicit mismatch", () => {
    const info = {
      pid: process.pid,
      host: "127.0.0.1",
      port: 19824,
      token: "t",
      version: BUILD_VERSION,
      profileKey: "path:/tmp/profile-a",
    };

    // Omitted profile inherits the active profile daemon on the warm path.
    setDefaultProfileOptions(null);
    assert.equal(canUseFileWarmPath(info), true);

    setDefaultProfileOptions({
      kind: "path",
      input: "/tmp/profile-b",
      userDataDir: "/tmp/profile-b",
      profileKey: "path:/tmp/profile-b",
    });
    assert.equal(canUseFileWarmPath(info), false);

    setDefaultProfileOptions({
      kind: "path",
      input: "/tmp/profile-a",
      userDataDir: "/tmp/profile-a",
      profileKey: "path:/tmp/profile-a",
    });
    assert.equal(canUseFileWarmPath(info), true);
  });

  it("forwards profile flags in buildDaemonSpawnSpec()", () => {
    const spec = buildDaemonSpawnSpec(
      "/app/daemon.js",
      { host: "127.0.0.1", port: 19222 },
      {},
      [],
      {
        userDataDir: "/tmp/snapshots/chrome-profile-1-abcd",
        profileDirectory: "Profile 1",
        chromeExecutable: "/usr/bin/google-chrome",
        profileKey: "named:/home/alice/.config/google-chrome::Profile 1",
        snapshotCleanup: true,
      },
    );

    assert.ok(spec.args.includes("--user-data-dir"));
    assert.ok(spec.args.includes("/tmp/snapshots/chrome-profile-1-abcd"));
    assert.ok(spec.args.includes("--profile-directory"));
    assert.ok(spec.args.includes("Profile 1"));
    assert.ok(spec.args.includes("--chrome-executable"));
    assert.ok(spec.args.includes("/usr/bin/google-chrome"));
    assert.ok(spec.args.includes("--profile-key"));
    assert.ok(spec.args.includes("named:/home/alice/.config/google-chrome::Profile 1"));
    assert.ok(spec.args.includes("--snapshot-cleanup"));
  });
});
