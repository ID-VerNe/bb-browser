/**
 * Shared Chromium profile discovery, classification, resolution, and lock-safe
 * snapshot tests.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  SNAPSHOT_OWNER_FILE,
  createProfileSnapshot,
  defaultChromiumUserDataRoots,
  discoverChromeProfiles,
  expandProfilePath,
  getProfileSnapshotsDir,
  isProfilePath,
  isSnapshotDirectory,
  parseLocalStateProfiles,
  pruneOrphanedProfileSnapshots,
  removeProfileSnapshot,
  resolveProfileSpec,
  writeSnapshotOwner,
  type DiscoveredChromeProfile,
} from "../index.js";

describe("defaultChromiumUserDataRoots", () => {
  it("returns Chrome, Chromium, Edge, and Brave roots on darwin, linux, and win32", () => {
    const macRoots = defaultChromiumUserDataRoots({
      platform: "darwin",
      homeDir: "/Users/alice",
      env: {},
    });
    assert.ok(macRoots.some((r) => r.browserId === "chrome" && r.userDataDir.includes("Google/Chrome")));
    assert.ok(macRoots.some((r) => r.browserId === "chromium"));
    assert.ok(macRoots.some((r) => r.browserId === "edge"));
    assert.ok(macRoots.some((r) => r.browserId === "brave"));

    const linuxRoots = defaultChromiumUserDataRoots({
      platform: "linux",
      homeDir: "/home/alice",
      env: {},
    });
    assert.ok(linuxRoots.some((r) => r.browserId === "chrome" && r.userDataDir === "/home/alice/.config/google-chrome"));
    assert.ok(linuxRoots.some((r) => r.browserId === "chromium" && r.userDataDir === "/home/alice/.config/chromium"));
    assert.ok(linuxRoots.some((r) => r.browserId === "edge"));
    assert.ok(linuxRoots.some((r) => r.browserId === "brave"));

    const winRoots = defaultChromiumUserDataRoots({
      platform: "win32",
      env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
    });
    assert.ok(
      winRoots.some(
        (r) =>
          r.browserId === "chrome" &&
          r.userDataDir === "C:\\Users\\alice\\AppData\\Local\\Google\\Chrome\\User Data",
      ),
    );
    assert.ok(winRoots.some((r) => r.browserId === "edge"));
    assert.ok(winRoots.some((r) => r.browserId === "brave"));
    assert.ok(winRoots.some((r) => r.browserId === "chromium"));
  });
});

describe("parseLocalStateProfiles & discoverChromeProfiles", () => {
  it("parses profile.info_cache entries with Default ordered first", () => {
    const localState = JSON.stringify({
      profile: {
        info_cache: {
          "Profile 2": { name: "Personal", user_name: "me@example.com" },
          Default: { name: "Work", gaia_name: "Alice" },
          "Profile 1": { shortcut_name: "Staging" },
          "../evil": { name: "Ignored Traversal" },
        },
      },
    });
    const profiles = parseLocalStateProfiles(
      localState,
      {
        browserId: "chrome",
        browser: "Google Chrome",
        userDataDir: "/home/alice/.config/google-chrome",
      },
      "/usr/bin/google-chrome",
      {
        platform: "linux",
        existsSync: (p) => !p.includes("evil"),
      },
    );

    assert.equal(profiles.length, 3);
    assert.equal(profiles[0].directory, "Default");
    assert.equal(profiles[0].name, "Work");
    assert.equal(profiles[0].executablePath, "/usr/bin/google-chrome");
    assert.equal(profiles[1].directory, "Profile 1");
    assert.equal(profiles[1].name, "Staging");
    assert.equal(profiles[2].directory, "Profile 2");
    assert.equal(profiles[2].name, "Personal");
    assert.equal(profiles[2].userName, "me@example.com");
  });

  it("returns empty array for malformed Local State JSON or missing info_cache", () => {
    const root = {
      browserId: "chrome" as const,
      browser: "Google Chrome",
      userDataDir: "/tmp/chrome",
    };
    assert.deepEqual(parseLocalStateProfiles("{not-json", root, null), []);
    assert.deepEqual(parseLocalStateProfiles("{}", root, null), []);
    assert.deepEqual(parseLocalStateProfiles(JSON.stringify({ profile: {} }), root, null), []);
  });

  it("discovers profiles across multiple browsers and matches executables", () => {
    const files: Record<string, string> = {
      "/home/alice/.config/google-chrome/Local State": JSON.stringify({
        profile: { info_cache: { Default: { name: "Work" } } },
      }),
      "/home/alice/.config/BraveSoftware/Brave-Browser/Local State": JSON.stringify({
        profile: { info_cache: { "Profile 1": { name: "Research" } } },
      }),
    };
    const existing = new Set<string>([
      ...Object.keys(files),
      "/home/alice/.config/google-chrome/Default",
      "/home/alice/.config/BraveSoftware/Brave-Browser/Profile 1",
      "/usr/bin/google-chrome",
      "/usr/bin/brave-browser",
    ]);

    const discovered = discoverChromeProfiles({
      platform: "linux",
      homeDir: "/home/alice",
      env: {},
      existsSync: (p) => existing.has(p),
      readFileSync: (p) => files[p],
      which: () => null,
    });

    assert.equal(discovered.length, 2);
    assert.equal(discovered[0].browserId, "chrome");
    assert.equal(discovered[0].executablePath, "/usr/bin/google-chrome");
    assert.equal(discovered[1].browserId, "brave");
    assert.equal(discovered[1].executablePath, "/usr/bin/brave-browser");
  });
});

describe("profile classification & resolution", () => {
  it("classifies /, ./, ../, ~, Windows drive paths, and existing dirs as custom paths", () => {
    assert.equal(isProfilePath("/tmp/my-profile"), true);
    assert.equal(isProfilePath("./my-profile"), true);
    assert.equal(isProfilePath("../my-profile"), true);
    assert.equal(isProfilePath("~/.bb-profiles/staging"), true);
    assert.equal(isProfilePath("~"), true);
    assert.equal(isProfilePath("C:\\Users\\alice\\profile"), true);
    assert.equal(isProfilePath("D:/profiles/work"), true);
    assert.equal(
      isProfilePath("existing-dir-name", { isDirectory: (p) => p.endsWith("existing-dir-name") }),
      true,
    );

    assert.equal(isProfilePath("Work", { isDirectory: () => false }), false);
    assert.equal(isProfilePath("Profile 1", { isDirectory: () => false }), false);
    assert.equal(isProfilePath("chrome:Work", { isDirectory: () => false }), false);
  });

  it("expands ~ and resolves relative paths", () => {
    assert.equal(
      expandProfilePath("~/.bb-profiles/staging", { homeDir: "/home/alice", cwd: "/work", platform: "linux" }),
      "/home/alice/.bb-profiles/staging",
    );
    assert.equal(
      expandProfilePath("./staging", { homeDir: "/home/alice", cwd: "/work", platform: "linux" }),
      "/work/staging",
    );
  });

  const sampleProfiles: DiscoveredChromeProfile[] = [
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
      name: "Work",
      directory: "Default",
      userDataDir: "/home/alice/.config/BraveSoftware/Brave-Browser",
      profileDir: "/home/alice/.config/BraveSoftware/Brave-Browser/Default",
      executablePath: "/usr/bin/brave-browser",
    },
    {
      browser: "Google Chrome",
      browserId: "chrome",
      name: "Personal",
      directory: "Default",
      userDataDir: "/home/alice/.config/google-chrome",
      profileDir: "/home/alice/.config/google-chrome/Default",
      executablePath: "/usr/bin/google-chrome",
    },
  ];

  it("resolves unique display name, directory name, and <browser>:<profile> disambiguation", () => {
    const byName = resolveProfileSpec("Personal", {
      profiles: sampleProfiles,
      isDirectory: () => false,
    });
    assert.equal(byName.kind, "named");
    assert.equal(byName.profile.directory, "Default");
    assert.equal(byName.profile.browserId, "chrome");

    const byDir = resolveProfileSpec("Profile 1", {
      profiles: sampleProfiles,
      isDirectory: () => false,
    });
    assert.equal(byDir.kind, "named");
    assert.equal(byDir.profile.name, "Work");

    const disambiguated = resolveProfileSpec("brave:Work", {
      profiles: sampleProfiles,
      isDirectory: () => false,
    });
    assert.equal(disambiguated.kind, "named");
    assert.equal(disambiguated.profile.browserId, "brave");
  });

  it("throws actionable errors listing available profiles on unknown or ambiguous names", () => {
    assert.throws(
      () =>
        resolveProfileSpec("Work", {
          profiles: sampleProfiles,
          isDirectory: () => false,
        }),
      /Ambiguous --profile "Work".*chrome:Work.*brave:Work/s,
    );

    assert.throws(
      () =>
        resolveProfileSpec("Nonexistent", {
          profiles: sampleProfiles,
          isDirectory: () => false,
        }),
      /Profile "Nonexistent" not found.*chrome:Personal/s,
    );
  });
});

describe("lock-safe profile snapshot & orphan pruning", () => {
  let tmpDir: string;
  let bbHome: string;
  let sourceRoot: string;
  let sourceProfileDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "bb-profile-snap-"));
    bbHome = path.join(tmpDir, "bb-home");
    sourceRoot = path.join(tmpDir, "chrome-user-data");
    sourceProfileDir = path.join(sourceRoot, "Profile 1");
    mkdirSync(sourceProfileDir, { recursive: true });
    writeFileSync(path.join(sourceRoot, "Local State"), '{"os_crypt":{"encrypted_key":"abc"}}', "utf8");
    writeFileSync(path.join(sourceProfileDir, "Preferences"), '{"profile":{"name":"Work"}}', "utf8");
    // SQLite state files + WAL/SHM sidecars
    writeFileSync(path.join(sourceProfileDir, "Cookies"), "sqlite-cookies", "utf8");
    writeFileSync(path.join(sourceProfileDir, "Cookies-wal"), "cookies-wal", "utf8");
    writeFileSync(path.join(sourceProfileDir, "Cookies-shm"), "cookies-shm", "utf8");
    writeFileSync(path.join(sourceProfileDir, "Login Data"), "login-db", "utf8");
    writeFileSync(path.join(sourceProfileDir, "Login Data-wal"), "login-wal", "utf8");
    writeFileSync(path.join(sourceProfileDir, "Web Data"), "web-db", "utf8");
    // Lock files and transient caches that MUST be skipped
    writeFileSync(path.join(sourceProfileDir, "SingletonLock"), "lock", "utf8");
    writeFileSync(path.join(sourceProfileDir, "SingletonSocket"), "sock", "utf8");
    writeFileSync(path.join(sourceProfileDir, "SingletonCookie"), "cookie", "utf8");
    writeFileSync(path.join(sourceProfileDir, "lockfile"), "winlock", "utf8");
    for (const cacheDir of ["Cache", "Code Cache", "GPUCache", "GrShaderCache", "ShaderCache"]) {
      const dir = path.join(sourceProfileDir, cacheDir);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "blob"), "cached-bytes", "utf8");
    }
    try {
      symlinkSync("hostname-12345", path.join(sourceProfileDir, "dangling-link"));
    } catch {}
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("copies Local State, profile files, and SQLite WAL/SHM sidecars while skipping locks and caches", async () => {
    const profile: DiscoveredChromeProfile = {
      browser: "Google Chrome",
      browserId: "chrome",
      name: "Work",
      directory: "Profile 1",
      userDataDir: sourceRoot,
      profileDir: sourceProfileDir,
      executablePath: "/usr/bin/google-chrome",
    };

    const snap = await createProfileSnapshot(profile, { bbBrowserHome: bbHome, pid: process.pid });
    assert.equal(isSnapshotDirectory(snap.snapshotDir, bbHome), true);
    assert.equal(snap.profileDirectory, "Profile 1");
    assert.equal(
      readFileSync(path.join(snap.snapshotDir, "Local State"), "utf8"),
      '{"os_crypt":{"encrypted_key":"abc"}}',
    );
    const destProfile = path.join(snap.snapshotDir, "Profile 1");
    assert.equal(readFileSync(path.join(destProfile, "Cookies"), "utf8"), "sqlite-cookies");
    assert.equal(readFileSync(path.join(destProfile, "Cookies-wal"), "utf8"), "cookies-wal");
    assert.equal(readFileSync(path.join(destProfile, "Cookies-shm"), "utf8"), "cookies-shm");
    assert.equal(readFileSync(path.join(destProfile, "Login Data"), "utf8"), "login-db");
    assert.equal(readFileSync(path.join(destProfile, "Login Data-wal"), "utf8"), "login-wal");
    assert.equal(readFileSync(path.join(destProfile, "Web Data"), "utf8"), "web-db");

    // Lock files and transient caches excluded
    for (const lockName of ["SingletonLock", "SingletonSocket", "SingletonCookie", "lockfile", "dangling-link"]) {
      assert.equal(existsSync(path.join(destProfile, lockName)), false, `should skip ${lockName}`);
    }
    for (const cacheDir of ["Cache", "Code Cache", "GPUCache", "GrShaderCache", "ShaderCache"]) {
      assert.equal(existsSync(path.join(destProfile, cacheDir)), false, `should skip ${cacheDir}`);
    }

    // Original profile directory remains untouched
    assert.equal(existsSync(path.join(sourceProfileDir, "SingletonLock")), true);
    assert.equal(existsSync(path.join(sourceProfileDir, SNAPSHOT_OWNER_FILE)), false);

    // Removal refuses paths outside snapshots/
    assert.equal(removeProfileSnapshot(sourceRoot, bbHome), false);
    assert.equal(existsSync(sourceRoot), true);

    // Removal deletes valid snapshot dir
    assert.equal(removeProfileSnapshot(snap.snapshotDir, bbHome), true);
    assert.equal(existsSync(snap.snapshotDir), false);
  });

  it("prunes orphaned snapshots from dead PIDs while preserving live PIDs and excluded dir", () => {
    const snapshotsRoot = getProfileSnapshotsDir(bbHome);
    const deadDir = path.join(snapshotsRoot, "chrome-dead-1111");
    const liveDir = path.join(snapshotsRoot, "chrome-live-2222");
    const excludedDir = path.join(snapshotsRoot, "chrome-excluded-3333");
    writeSnapshotOwner(deadDir, { pid: 999001, createdAt: Date.now() });
    writeSnapshotOwner(liveDir, { pid: 999002, createdAt: Date.now() });
    writeSnapshotOwner(excludedDir, { pid: 999003, createdAt: Date.now() });

    const pruned = pruneOrphanedProfileSnapshots({
      bbBrowserHome: bbHome,
      excludeDir: excludedDir,
      isAlive: (pid) => pid === 999002,
    });

    assert.deepEqual(pruned, [deadDir]);
    assert.equal(existsSync(deadDir), false);
    assert.equal(existsSync(liveDir), true);
    assert.equal(existsSync(excludedDir), true);
  });

  it("handles nested subdirectories, sidecars ordered before parent DB, missing sidecars, symlinks, and missing profileDir under concurrency", async () => {
    // Deeply nested subdirectories with > 32 files to exercise bounded concurrency
    const nestedRoot = path.join(sourceProfileDir, "Extensions", "ext-1", "1.0.0", "assets");
    mkdirSync(nestedRoot, { recursive: true });
    for (let i = 0; i < 40; i++) {
      writeFileSync(path.join(nestedRoot, `file-${String(i).padStart(2, "0")}.txt`), `payload-${i}`, "utf8");
    }

    // Subdirectory where a SQLite sidecar appears before its parent DB alphabetically/in directory order
    const networkDir = path.join(sourceProfileDir, "Network");
    mkdirSync(networkDir, { recursive: true });
    writeFileSync(path.join(networkDir, "Cookies-wal"), "net-cookies-wal", "utf8");
    writeFileSync(path.join(networkDir, "Cookies-shm"), "net-cookies-shm", "utf8");
    writeFileSync(path.join(networkDir, "Cookies"), "net-cookies-db", "utf8");
    // SQLite DB with no sidecars at all (tests missing sidecar ENOENT handling)
    writeFileSync(path.join(networkDir, "History"), "net-history-db", "utf8");

    // Valid (non-dangling) symlink to a real file and to a directory must still be skipped
    try {
      symlinkSync(path.join(sourceProfileDir, "Preferences"), path.join(nestedRoot, "link-to-file"));
      symlinkSync(networkDir, path.join(nestedRoot, "link-to-dir"));
    } catch {}

    const profile: DiscoveredChromeProfile = {
      browser: "Google Chrome",
      browserId: "chrome",
      name: "Work",
      directory: "Profile 1",
      userDataDir: sourceRoot,
      profileDir: sourceProfileDir,
      executablePath: "/usr/bin/google-chrome",
    };

    const snap = await createProfileSnapshot(profile, { bbBrowserHome: bbHome, pid: process.pid });
    const destProfile = path.join(snap.snapshotDir, "Profile 1");

    // Verify all 40 concurrent nested files copied intact
    for (let i = 0; i < 40; i++) {
      assert.equal(
        readFileSync(path.join(destProfile, "Extensions", "ext-1", "1.0.0", "assets", `file-${String(i).padStart(2, "0")}.txt`), "utf8"),
        `payload-${i}`,
      );
    }

    // Verify SQLite DB + sidecars and DB without sidecars
    assert.equal(readFileSync(path.join(destProfile, "Network", "Cookies"), "utf8"), "net-cookies-db");
    assert.equal(readFileSync(path.join(destProfile, "Network", "Cookies-wal"), "utf8"), "net-cookies-wal");
    assert.equal(readFileSync(path.join(destProfile, "Network", "Cookies-shm"), "utf8"), "net-cookies-shm");
    assert.equal(readFileSync(path.join(destProfile, "Network", "History"), "utf8"), "net-history-db");
    assert.equal(existsSync(path.join(destProfile, "Network", "History-wal")), false);
    assert.equal(existsSync(path.join(destProfile, "Network", "History-shm")), false);

    // Verify symlinks skipped under concurrency
    assert.equal(existsSync(path.join(destProfile, "Extensions", "ext-1", "1.0.0", "assets", "link-to-file")), false);
    assert.equal(existsSync(path.join(destProfile, "Extensions", "ext-1", "1.0.0", "assets", "link-to-dir")), false);

    // Verify owner metadata file was written asynchronously
    const owner = JSON.parse(readFileSync(path.join(snap.snapshotDir, SNAPSHOT_OWNER_FILE), "utf8"));
    assert.equal(owner.pid, process.pid);
    assert.equal(owner.profileDirectory, "Profile 1");

    // Missing profileDir still creates an empty destination directory
    const missingProfile: DiscoveredChromeProfile = {
      ...profile,
      directory: "Profile Missing",
      profileDir: path.join(sourceRoot, "Profile Missing"),
    };
    const missingSnap = await createProfileSnapshot(missingProfile, { bbBrowserHome: bbHome, pid: process.pid });
    assert.equal(existsSync(path.join(missingSnap.snapshotDir, "Profile Missing")), true);
  });
});
