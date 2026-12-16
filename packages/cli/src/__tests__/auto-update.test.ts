/**
 * Background self-update tests. All filesystem/network/child-process effects
 * are injected or redirected to temp dirs, so no real npm install runs.
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildNpmInstallArgs,
  detectNpmGlobalInstall,
  isAutoUpdateDisabled,
  maybeAutoUpdate,
  resolveNpmCommand,
  runAutoUpdateWorker,
  UPDATE_PACKAGE_NAME,
  type InstallInfo,
  type NpmGlobalInstall,
} from "../auto-update.js";

const dirs: string[] = [];

function tempDir(prefix = "bb-auto-update-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const NOW = 1_800_000_000_000;

function npmGlobalInstall(): NpmGlobalInstall {
  return {
    kind: "npm-global",
    packageRoot: join(tempDir(), "node_modules", "@id-verne", "bb-browser"),
    npmPrefix: tempDir(),
  };
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8"));
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("detectNpmGlobalInstall", () => {
  it("accepts a real native npm-global layout with the bin shim present", () => {
    const prefix = tempDir();
    const isWindows = process.platform === "win32";
    const root = isWindows
      ? join(prefix, "node_modules", "@id-verne", "bb-browser")
      : join(prefix, "lib", "node_modules", "@id-verne", "bb-browser");
    mkdirSync(join(root, "dist"), { recursive: true });
    if (isWindows) {
      writeFileSync(join(prefix, "bb-browser.cmd"), "@echo off\r\n");
    } else {
      mkdirSync(join(prefix, "bin"), { recursive: true });
      writeFileSync(join(prefix, "bin", "bb-browser"), "#!/bin/sh\n");
    }

    const info = detectNpmGlobalInstall(root);
    assert.equal(info.kind, "npm-global");
    assert.equal(info.npmPrefix, prefix);
    assert.equal(info.packageRoot, root);
  });

  it("accepts a Windows layout with the bin shim present", () => {
    const root = "C:\\Users\\Alice\\AppData\\Roaming\\npm\\node_modules\\@id-verne\\bb-browser";
    const seen: string[] = [];
    const info = detectNpmGlobalInstall(root, {
      platform: "win32",
      realpath: (path) => path,
      exists: (path) => {
        seen.push(path);
        return path === "C:\\Users\\Alice\\AppData\\Roaming\\npm\\bb-browser.cmd";
      },
    });
    assert.equal(info.kind, "npm-global");
    assert.equal(info.npmPrefix, "C:\\Users\\Alice\\AppData\\Roaming\\npm");
    assert.ok(seen.includes("C:\\Users\\Alice\\AppData\\Roaming\\npm\\bb-browser.cmd"));
  });

  it("keeps the trailing separator for a Windows drive-root prefix", () => {
    const info = detectNpmGlobalInstall("C:\\node_modules\\@id-verne\\bb-browser", {
      platform: "win32",
      realpath: (path) => path,
      exists: (path) => path === "C:\\bb-browser.cmd",
    });
    assert.equal(info.kind, "npm-global");
    assert.equal(info.npmPrefix, "C:\\");
  });

  it("accepts a POSIX layout under <prefix>/lib and <prefix>/bin", () => {
    const root = "/usr/local/lib/node_modules/@id-verne/bb-browser";
    const seen: string[] = [];
    const info = detectNpmGlobalInstall(root, {
      platform: "linux",
      realpath: (path) => path,
      exists: (path) => {
        seen.push(path);
        return path === "/usr/local/bin/bb-browser";
      },
    });
    assert.equal(info.kind, "npm-global");
    assert.equal(info.npmPrefix, "/usr/local");
    assert.ok(seen.includes("/usr/local/bin/bb-browser"));
    assert.ok(!seen.includes("/usr/local/lib/bb-browser"));
  });

  it("accepts a POSIX root prefix (/lib/node_modules with /bin shim)", () => {
    const info = detectNpmGlobalInstall("/lib/node_modules/@id-verne/bb-browser", {
      platform: "linux",
      realpath: (path) => path,
      exists: (path) => path === "/bin/bb-browser",
    });
    assert.equal(info.kind, "npm-global");
    assert.equal(info.npmPrefix, "/");
  });

  it("rejects a project-local node_modules copy (no shim at prefix)", () => {
    for (const root of [
      "C:\\work\\proj\\node_modules\\@id-verne\\bb-browser",
      "/home/alice/project/node_modules/@id-verne/bb-browser",
    ]) {
      const info = detectNpmGlobalInstall(root, {
        platform: root.startsWith("/") ? "linux" : "win32",
        realpath: (path) => path,
        exists: () => false,
      });
      assert.equal(info.kind, "local", root);
    }
  });

  it("rejects a POSIX install whose shim is missing", () => {
    const info = detectNpmGlobalInstall("/opt/node/lib/node_modules/@id-verne/bb-browser", {
      platform: "darwin",
      realpath: (path) => path,
      exists: () => false,
    });
    assert.equal(info.kind, "local");
  });

  it("rejects a source checkout outside node_modules", () => {
    const root = tempDir();
    mkdirSync(join(root, "dist"), { recursive: true });
    assert.equal(detectNpmGlobalInstall(root).kind, "source");
  });

  it("rejects other packages inside node_modules", () => {
    const prefix = tempDir();
    const root = join(prefix, "node_modules", "some-other-pkg");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(prefix, "bb-browser"), "#!/bin/sh\n");
    assert.equal(detectNpmGlobalInstall(root).kind, "other");
  });

  it("rejects symlinked installs such as npm link", () => {
    const realRoot = tempDir();
    mkdirSync(join(realRoot, "dist"), { recursive: true });
    const prefix = tempDir();
    const linkParent = join(prefix, "node_modules", "@id-verne");
    mkdirSync(linkParent, { recursive: true });
    writeFileSync(join(prefix, "bb-browser"), "#!/bin/sh\n");
    const linkRoot = join(linkParent, "bb-browser");
    try {
      symlinkSync(realRoot, linkRoot, process.platform === "win32" ? "junction" : "dir");
    } catch {
      return; // junction creation unavailable in this environment
    }

    assert.equal(detectNpmGlobalInstall(linkRoot).kind, "linked");
  });
});

describe("resolveNpmCommand", () => {
  it("prefers node_modules/npm next to the node executable", () => {
    const nodeDir = join(tempDir(), "nodejs");
    const expected = join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js");
    assert.deepEqual(
      resolveNpmCommand(nodeDir, (path) => path === expected),
      { command: process.execPath, prefixArgs: [expected] },
    );
  });

  it("falls back to ../lib/node_modules/npm", () => {
    const nodeDir = join(tempDir(), "bin");
    const expected = join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");
    assert.deepEqual(
      resolveNpmCommand(nodeDir, (path) => path === expected),
      { command: process.execPath, prefixArgs: [expected] },
    );
  });

  it("returns null instead of falling back to a shell .cmd invocation", () => {
    assert.equal(resolveNpmCommand("C:\\nowhere", () => false), null);
  });
});

describe("isAutoUpdateDisabled", () => {
  for (const [value, expected] of [
    [undefined, false],
    ["", false],
    ["0", false],
    ["false", false],
    ["off", false],
    ["1", true],
    ["true", true],
    ["yes", true],
  ] as Array<[string | undefined, boolean]>) {
    it(`${JSON.stringify(value)} -> ${expected}`, () => {
      assert.equal(
        isAutoUpdateDisabled(value === undefined ? {} : { BB_BROWSER_NO_AUTO_UPDATE: value }),
        expected,
      );
    });
  }
  it("also disables under CI unless CI=false", () => {
    assert.equal(isAutoUpdateDisabled({ CI: "true" }), true);
    assert.equal(isAutoUpdateDisabled({ CI: "1" }), true);
    assert.equal(isAutoUpdateDisabled({ CI: "false" }), false);
    assert.equal(isAutoUpdateDisabled({ CI: "true", BB_BROWSER_NO_AUTO_UPDATE: "0" }), true);
  });
});

describe("maybeAutoUpdate", () => {
  it("schedules the worker for a newer version on an npm-global install", () => {
    const dir = tempDir();
    const install = npmGlobalInstall();
    const spawned: Array<{ version: string; prefix: string }> = [];
    const opts = {
      currentVersion: "2026.1202.102454",
      latest: "2026.1216.43747",
      now: () => NOW,
      statePath: join(dir, "state.json"),
      lockPath: join(dir, "update.lock"),
      detectInstall: (): InstallInfo => install,
      spawnWorker: (version: string, i: NpmGlobalInstall) => {
        spawned.push({ version, prefix: i.npmPrefix });
        return true;
      },
    };

    assert.equal(maybeAutoUpdate(opts), true);
    assert.deepEqual(spawned, [{ version: "2026.1216.43747", prefix: install.npmPrefix }]);
    assert.deepEqual(readJson(opts.statePath), {
      attemptedAt: NOW,
      version: "2026.1216.43747",
      status: "started",
    });
  });

  it("falls back to the manual hint after a failed attempt within the retry window", () => {
    const dir = tempDir();
    const statePath = join(dir, "state.json");
    writeFileSync(statePath, JSON.stringify({
      attemptedAt: NOW - 1000,
      version: "2026.1216.43747",
      status: "failed",
      message: "EACCES",
    }));
    let spawned = 0;
    assert.equal(
      maybeAutoUpdate({
        currentVersion: "2026.1202.102454",
        latest: "2026.1216.43747",
        now: () => NOW,
        statePath,
        lockPath: join(dir, "update.lock"),
        detectInstall: (): InstallInfo => npmGlobalInstall(),
        spawnWorker: () => { spawned++; return true; },
      }),
      false,
    );
    assert.equal(spawned, 0);
  });

  it("retries when a started state is older than install timeout + lock stale", () => {
    const dir = tempDir();
    const statePath = join(dir, "state.json");
    const staleAt = NOW - (13 * 60 * 1000 + 1);
    writeFileSync(statePath, JSON.stringify({
      attemptedAt: staleAt,
      version: "2026.1216.43747",
      status: "started",
    }));
    let spawned = 0;
    assert.equal(
      maybeAutoUpdate({
        currentVersion: "2026.1202.102454",
        latest: "2026.1216.43747",
        now: () => NOW,
        statePath,
        lockPath: join(dir, "update.lock"),
        detectInstall: (): InstallInfo => npmGlobalInstall(),
        spawnWorker: () => { spawned++; return true; },
      }),
      true,
    );
    assert.equal(spawned, 1);
  });

  it("does not spawn again for the same version inside the retry window", () => {
    const dir = tempDir();
    let spawned = 0;
    const base = {
      currentVersion: "2026.1202.102454",
      latest: "2026.1216.43747",
      statePath: join(dir, "state.json"),
      lockPath: join(dir, "update.lock"),
      detectInstall: (): InstallInfo => npmGlobalInstall(),
      spawnWorker: () => { spawned++; return true; },
    };

    assert.equal(maybeAutoUpdate({ ...base, now: () => NOW }), true);
    assert.equal(maybeAutoUpdate({ ...base, now: () => NOW + 1000 }), true);
    assert.equal(spawned, 1);

    // After the retry window a still-old CLI tries the newer version again.
    assert.equal(maybeAutoUpdate({ ...base, now: () => NOW + 24 * 60 * 60 * 1000 }), true);
    assert.equal(spawned, 2);
  });

  it("retries immediately when a newer version than the last attempt appears", () => {
    const dir = tempDir();
    const versions: string[] = [];
    const base = {
      currentVersion: "2026.1202.102454",
      now: () => NOW,
      statePath: join(dir, "state.json"),
      lockPath: join(dir, "update.lock"),
      detectInstall: (): InstallInfo => npmGlobalInstall(),
      spawnWorker: (version: string) => { versions.push(version); return true; },
    };

    assert.equal(maybeAutoUpdate({ ...base, latest: "2026.1216.43747" }), true);
    assert.equal(maybeAutoUpdate({ ...base, latest: "2026.1217.101010" }), true);
    assert.deepEqual(versions, ["2026.1216.43747", "2026.1217.101010"]);
  });

  it("does nothing when the CLI is up to date or ahead", () => {
    const dir = tempDir();
    let spawned = 0;
    const base = {
      currentVersion: "2026.1202.102454",
      now: () => NOW,
      statePath: join(dir, "state.json"),
      lockPath: join(dir, "update.lock"),
      detectInstall: (): InstallInfo => npmGlobalInstall(),
      spawnWorker: () => { spawned++; return true; },
    };

    assert.equal(maybeAutoUpdate({ ...base, latest: "2026.1202.102454" }), false);
    assert.equal(maybeAutoUpdate({ ...base, latest: "2026.1201.1" }), false);
    assert.equal(spawned, 0);
  });

  it("reports unsupported installs as unhandled so the manual hint still shows", () => {
    const dir = tempDir();
    let spawned = 0;
    for (const kind of ["source", "linked", "local", "other", "unknown"] as const) {
      assert.equal(
        maybeAutoUpdate({
          currentVersion: "2026.1202.102454",
          latest: "2026.1216.43747",
          now: () => NOW,
          statePath: join(dir, "state.json"),
          lockPath: join(dir, "update.lock"),
          detectInstall: (): InstallInfo => ({ kind, packageRoot: join(dir, "pkg") }),
          spawnWorker: () => { spawned++; return true; },
        }),
        false,
        kind,
      );
    }
    assert.equal(spawned, 0);
  });

  it("treats a future state timestamp as already handled (clock skew)", () => {
    const dir = tempDir();
    const statePath = join(dir, "state.json");
    writeFileSync(statePath, JSON.stringify({
      attemptedAt: NOW + 60_000,
      version: "2026.1216.43747",
      status: "failed",
    }));
    let spawned = 0;
    assert.equal(
      maybeAutoUpdate({
        currentVersion: "2026.1202.102454",
        latest: "2026.1216.43747",
        now: () => NOW,
        statePath,
        lockPath: join(dir, "update.lock"),
        detectInstall: (): InstallInfo => npmGlobalInstall(),
        spawnWorker: () => { spawned++; return true; },
      }),
      true,
    );
    assert.equal(spawned, 0);
  });

  it("skips when another updater holds a fresh lock", () => {
    const dir = tempDir();
    const lockPath = join(dir, "update.lock");
    writeFileSync(lockPath, "{}");
    const fresh = new Date(NOW);
    utimesSync(lockPath, fresh, fresh);
    let spawned = 0;
    assert.equal(
      maybeAutoUpdate({
        currentVersion: "2026.1202.102454",
        latest: "2026.1216.43747",
        now: () => NOW,
        statePath: join(dir, "state.json"),
        lockPath,
        detectInstall: (): InstallInfo => npmGlobalInstall(),
        spawnWorker: () => { spawned++; return true; },
      }),
      true,
    );
    assert.equal(spawned, 0);
  });

  it("reclaims a stale lock left by a crashed updater", () => {
    const dir = tempDir();
    const lockPath = join(dir, "update.lock");
    writeFileSync(lockPath, "{}");
    const old = new Date(NOW - 11 * 60 * 1000);
    utimesSync(lockPath, old, old);
    let spawned = 0;
    assert.equal(
      maybeAutoUpdate({
        currentVersion: "2026.1202.102454",
        latest: "2026.1216.43747",
        now: () => NOW,
        statePath: join(dir, "state.json"),
        lockPath,
        detectInstall: (): InstallInfo => npmGlobalInstall(),
        spawnWorker: () => { spawned++; return true; },
      }),
      true,
    );
    assert.equal(spawned, 1);
  });

  it("releases the lock and clears state when the worker cannot be spawned", () => {
    const dir = tempDir();
    const statePath = join(dir, "state.json");
    const lockPath = join(dir, "update.lock");
    const opts = {
      currentVersion: "2026.1202.102454",
      latest: "2026.1216.43747",
      now: () => NOW,
      statePath,
      lockPath,
      detectInstall: (): InstallInfo => npmGlobalInstall(),
      spawnWorker: () => false,
    };

    assert.equal(maybeAutoUpdate(opts), false);
    assert.throws(() => readFileSync(lockPath));
    assert.throws(() => readFileSync(statePath));
  });
});

describe("runAutoUpdateWorker", () => {
  it("records success and releases the lock", () => {
    const dir = tempDir();
    const statePath = join(dir, "state.json");
    const lockPath = join(dir, "update.lock");
    const logPath = join(dir, "update.log");
    writeFileSync(lockPath, "{}");

    const ok = runAutoUpdateWorker({
      version: "2026.1216.43747",
      npmPrefix: dir,
      statePath,
      lockPath,
      logPath,
      now: () => NOW,
      runInstall: () => ({ status: 0, output: "added 1 package" }),
    });

    assert.equal(ok, true);
    assert.deepEqual(readJson(statePath), {
      attemptedAt: NOW,
      version: "2026.1216.43747",
      status: "success",
      finishedAt: NOW,
    });
    assert.match(readFileSync(logPath, "utf8"), /auto-update 2026\.1216\.43747: success/);
    assert.throws(() => readFileSync(lockPath));
  });

  it("records failure with the npm output tail and releases the lock", () => {
    const dir = tempDir();
    const statePath = join(dir, "state.json");
    const lockPath = join(dir, "update.lock");
    const logPath = join(dir, "update.log");
    writeFileSync(lockPath, "{}");

    const ok = runAutoUpdateWorker({
      version: "2026.1216.43747",
      npmPrefix: dir,
      statePath,
      lockPath,
      logPath,
      now: () => NOW,
      runInstall: () => ({ status: 243, output: "npm ERR! code EACCES" }),
    });

    assert.equal(ok, false);
    const state = readJson(statePath);
    assert.equal(state.status, "failed");
    assert.match(String(state.message), /EACCES/);
    assert.match(readFileSync(logPath, "utf8"), /auto-update 2026\.1216\.43747: failed/);
    assert.throws(() => readFileSync(lockPath));
  });

  it("rejects an invalid version without running npm", () => {
    const dir = tempDir();
    let calls = 0;
    const ok = runAutoUpdateWorker({
      version: "2026.1216.43747; rm -rf /",
      npmPrefix: dir,
      statePath: join(dir, "state.json"),
      lockPath: join(dir, "update.lock"),
      logPath: join(dir, "update.log"),
      now: () => NOW,
      runInstall: () => { calls++; return { status: 0, output: "" }; },
    });
    assert.equal(ok, false);
    assert.equal(calls, 0);
  });

  it("keeps the parent's attemptedAt timestamp", () => {
    const dir = tempDir();
    const statePath = join(dir, "state.json");
    writeFileSync(statePath, JSON.stringify({
      attemptedAt: NOW - 5000,
      version: "2026.1216.43747",
      status: "started",
    }));

    runAutoUpdateWorker({
      version: "2026.1216.43747",
      npmPrefix: dir,
      statePath,
      lockPath: join(dir, "update.lock"),
      logPath: join(dir, "update.log"),
      now: () => NOW,
      runInstall: () => ({ status: 0, output: "" }),
    });

    const state = readJson(statePath);
    assert.equal(state.attemptedAt, NOW - 5000);
    assert.equal(state.status, "success");
  });
});

describe("buildNpmInstallArgs", () => {
  it("targets the scoped package at the exact version and prefix", () => {
    const args = buildNpmInstallArgs("2026.1216.43747", "C:\\Users\\x\\AppData\\Roaming\\npm");
    assert.deepEqual(args, [
      "install",
      "-g",
      "--prefix",
      "C:\\Users\\x\\AppData\\Roaming\\npm",
      `${UPDATE_PACKAGE_NAME}@2026.1216.43747`,
      "--no-audit",
      "--no-fund",
      "--loglevel=error",
    ]);
  });
});
