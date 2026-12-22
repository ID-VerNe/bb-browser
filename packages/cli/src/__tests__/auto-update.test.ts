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
  describeInstallFailure,
  detectNpmGlobalInstall,
  isAutoUpdateDisabled,
  isRetryableSilentFailure,
  maybeAutoUpdate,
  resolveNpmCommand,
  runAutoUpdateWorker,
  runInstallWithRetry,
  SILENT_RETRY_WINDOW_MS,
  UPDATE_PACKAGE_NAME,
  type InstallInfo,
  type InstallResult,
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
  it("records success, stops the running daemon and releases the lock", async () => {
    const dir = tempDir();
    const statePath = join(dir, "state.json");
    const lockPath = join(dir, "update.lock");
    const logPath = join(dir, "update.log");
    writeFileSync(lockPath, "{}");
    let stopCalls = 0;
    let sawLockDuringStop = false;

    const ok = await runAutoUpdateWorker({
      version: "2026.1216.43747",
      npmPrefix: dir,
      statePath,
      lockPath,
      logPath,
      now: () => NOW,
      runInstall: () => ({ status: 0, output: "added 1 package" }),
      stopDaemon: async () => {
        stopCalls++;
        sawLockDuringStop = readFileSync(lockPath, "utf8") === "{}";
      },
    });

    assert.equal(ok, true);
    assert.equal(stopCalls, 1);
    assert.equal(sawLockDuringStop, true, "stop must finish before the lock is released");
    assert.deepEqual(readJson(statePath), {
      attemptedAt: NOW,
      version: "2026.1216.43747",
      status: "success",
      finishedAt: NOW,
    });
    assert.match(readFileSync(logPath, "utf8"), /auto-update 2026\.1216\.43747: success/);
    assert.throws(() => readFileSync(lockPath));
  });

  it("does not stop the daemon on failure", async () => {
    const dir = tempDir();
    const statePath = join(dir, "state.json");
    const lockPath = join(dir, "update.lock");
    const logPath = join(dir, "update.log");
    writeFileSync(lockPath, "{}");
    let stopCalls = 0;

    const ok = await runAutoUpdateWorker({
      version: "2026.1216.43747",
      npmPrefix: dir,
      statePath,
      lockPath,
      logPath,
      now: () => NOW,
      runInstall: () => ({ status: 243, output: "npm ERR! code EACCES" }),
      stopDaemon: async () => { stopCalls++; },
    });

    assert.equal(ok, false);
    assert.equal(stopCalls, 0);
    const state = readJson(statePath);
    assert.equal(state.status, "failed");
    assert.match(String(state.message), /EACCES/);
    assert.match(readFileSync(logPath, "utf8"), /auto-update 2026\.1216\.43747: failed/);
    assert.throws(() => readFileSync(lockPath));
  });

  it("still reports success when stopping the daemon throws", async () => {
    const dir = tempDir();
    const statePath = join(dir, "state.json");
    const lockPath = join(dir, "update.lock");

    const ok = await runAutoUpdateWorker({
      version: "2026.1216.43747",
      npmPrefix: dir,
      statePath,
      lockPath,
      logPath: join(dir, "update.log"),
      now: () => NOW,
      runInstall: () => ({ status: 0, output: "added 1 package" }),
      stopDaemon: async () => { throw new Error("daemon unreachable"); },
    });

    assert.equal(ok, true);
    assert.equal(readJson(statePath).status, "success");
    assert.throws(() => readFileSync(lockPath));
  });

  it("rejects an invalid version without running npm or stopping the daemon", async () => {
    const dir = tempDir();
    let calls = 0;
    let stopCalls = 0;
    const ok = await runAutoUpdateWorker({
      version: "2026.1216.43747; rm -rf /",
      npmPrefix: dir,
      statePath: join(dir, "state.json"),
      lockPath: join(dir, "update.lock"),
      logPath: join(dir, "update.log"),
      now: () => NOW,
      runInstall: () => { calls++; return { status: 0, output: "" }; },
      stopDaemon: async () => { stopCalls++; },
    });
    assert.equal(ok, false);
    assert.equal(calls, 0);
    assert.equal(stopCalls, 0);
  });

  it("keeps the parent's attemptedAt timestamp", async () => {
    const dir = tempDir();
    const statePath = join(dir, "state.json");
    writeFileSync(statePath, JSON.stringify({
      attemptedAt: NOW - 5000,
      version: "2026.1216.43747",
      status: "started",
    }));

    await runAutoUpdateWorker({
      version: "2026.1216.43747",
      npmPrefix: dir,
      statePath,
      lockPath: join(dir, "update.lock"),
      logPath: join(dir, "update.log"),
      now: () => NOW,
      runInstall: () => ({ status: 0, output: "" }),
      stopDaemon: async () => {},
    });

    const state = readJson(statePath);
    assert.equal(state.attemptedAt, NOW - 5000);
    assert.equal(state.status, "success");
  });

  it("records non-empty diagnostics when npm fails without output", async () => {
    const dir = tempDir();
    const statePath = join(dir, "state.json");
    const lockPath = join(dir, "update.lock");
    const logPath = join(dir, "update.log");
    writeFileSync(lockPath, "{}");
    let stopCalls = 0;

    const ok = await runAutoUpdateWorker({
      version: "2026.1216.43747",
      npmPrefix: dir,
      statePath,
      lockPath,
      logPath,
      now: () => NOW,
      runInstall: () => ({
        status: 1,
        output: "",
        durationMs: 250,
        command: "node npm-cli.js",
      }),
      stopDaemon: async () => { stopCalls++; },
    });

    assert.equal(ok, false);
    assert.equal(stopCalls, 0);
    const state = readJson(statePath);
    assert.equal(state.status, "failed");
    assert.match(String(state.message), /exited with code 1 after 250ms/);
    assert.match(String(state.message), /\(npm produced no output\)/);
    assert.match(readFileSync(logPath, "utf8"), /exited with code 1 after 250ms/);
    assert.throws(() => readFileSync(lockPath));
  });
});

describe("describeInstallFailure", () => {
  it("explains an empty-output non-zero exit with code, duration and command", () => {
    const text = describeInstallFailure({
      status: 1,
      output: "",
      durationMs: 250,
      command: "C:////Program Files////nodejs////node.exe npm-cli.js",
    });
    assert.match(text, /exited with code 1 after 250ms/);
    assert.match(text, /\(npm produced no output\)/);
    assert.match(text, /command: .*node\.exe npm-cli\.js/);
  });

  it("records kill signal when status is null", () => {
    const text = describeInstallFailure({
      status: null,
      output: "",
      signal: "SIGTERM",
      durationMs: 40,
    });
    assert.match(text, /killed by signal SIGTERM after 40ms/);
    assert.match(text, /\(npm produced no output\)/);
  });

  it("labels timeouts and keeps npm output", () => {
    const text = describeInstallFailure({
      status: null,
      signal: "SIGTERM",
      output: "idealTree progress",
      timedOut: true,
      errorCode: "ETIMEDOUT",
      durationMs: 180000,
    });
    assert.match(text, /timed out after 180000ms/);
    assert.match(text, /idealTree progress/);
  });

  it("surfaces spawn errors and ENOENT codes", () => {
    const text = describeInstallFailure({
      status: null,
      output: "",
      errorCode: "ENOENT",
    });
    assert.match(text, /failed to run/);
    assert.match(text, /\(ENOENT\)/);
  });

  it("preserves npm error output verbatim", () => {
    const text = describeInstallFailure({
      status: 243,
      output: "npm ERR! code EACCES",
    });
    assert.match(text, /exited with code 243/);
    assert.match(text, /npm ERR! code EACCES/);
  });

  it("formats each attempt when a silent failure was retried", () => {
    const text = describeInstallFailure({
      status: 1,
      output: "",
      attempts: [
        { status: 1, output: "", durationMs: 90 },
        { status: 2, output: "", durationMs: 110 },
      ],
    });
    assert.match(text, /attempt 1\/2: npm install exited with code 1 after 90ms/);
    assert.match(text, /attempt 2\/2: npm install exited with code 2 after 110ms/);
  });
});

describe("runInstallWithRetry", () => {
  it("retries a silent early failure once and keeps the eventual success", () => {
    const sleeps: number[] = [];
    const results: InstallResult[] = [
      { status: 1, output: "", durationMs: 50 },
      { status: 0, output: "", durationMs: 400 },
    ];
    let calls = 0;
    const result = runInstallWithRetry(() => results[calls++], {
      sleep: (ms) => sleeps.push(ms),
    });
    assert.equal(calls, 2);
    assert.equal(result.status, 0);
    assert.deepEqual(sleeps, [300]);
  });

  it("keeps both attempts when the retry also fails silently", () => {
    const results: InstallResult[] = [
      { status: 1, output: "", durationMs: 50 },
      { status: 1, output: "", durationMs: 80 },
    ];
    let calls = 0;
    const result = runInstallWithRetry(() => results[calls++], {
      sleep: () => {},
    });
    assert.equal(calls, 2);
    assert.equal(result.status, 1);
    assert.equal(result.attempts?.length, 2);
    const text = describeInstallFailure(result);
    assert.match(text, /attempt 1\/2/);
    assert.match(text, /attempt 2\/2/);
    assert.match(text, /exited with code 1 after 50ms/);
    assert.match(text, /exited with code 1 after 80ms/);
  });

  it("does not retry failures that produced output", () => {
    let calls = 0;
    runInstallWithRetry(
      () => {
        calls++;
        return { status: 1, output: "npm ERR! code E404", durationMs: 100 };
      },
      { sleep: () => {} },
    );
    assert.equal(calls, 1);
  });

  it("does not retry slow silent failures", () => {
    let calls = 0;
    const result = runInstallWithRetry(
      () => {
        calls++;
        return {
          status: 1,
          output: "",
          durationMs: SILENT_RETRY_WINDOW_MS,
        };
      },
      { sleep: () => {} },
    );
    assert.equal(calls, 1);
    assert.equal(result.attempts, undefined);
  });

  it("does not retry timeouts even when output is empty and duration is short", () => {
    let calls = 0;
    runInstallWithRetry(
      () => {
        calls++;
        return {
          status: null,
          output: "",
          timedOut: true,
          durationMs: 10,
        };
      },
      { sleep: () => {} },
    );
    assert.equal(calls, 1);
  });

  it("does not retry a success", () => {
    let calls = 0;
    runInstallWithRetry(
      () => {
        calls++;
        return { status: 0, output: "", durationMs: 10 };
      },
      { sleep: () => {} },
    );
    assert.equal(calls, 1);
  });

  it("classifies silent early non-zero exits as retryable", () => {
    assert.equal(
      isRetryableSilentFailure({ status: 1, output: "  ", durationMs: 100 }),
      true,
    );
    assert.equal(
      isRetryableSilentFailure({ status: 1, output: "boom", durationMs: 100 }),
      false,
    );
    assert.equal(
      isRetryableSilentFailure({ status: 1, output: "", durationMs: 2500 }),
      false,
    );
    assert.equal(
      isRetryableSilentFailure({ status: 1, output: "" }),
      false,
    );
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
