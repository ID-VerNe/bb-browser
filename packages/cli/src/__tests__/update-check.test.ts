/**
 * #38 — update awareness. The registry check is injected everywhere, so no
 * test touches ~/.bb-browser or the network.
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  checkForUpdate,
  compareVersions,
  parseLatestVersion,
  runUpdateCheckWorker,
  updateCheckFlags,
  type CheckForUpdateOptions,
} from "../update-check.js";

const dirs: string[] = [];

function freshCache(): { dir: string; cachePath: string } {
  const dir = mkdtempSync(join(tmpdir(), "bb-update-check-"));
  dirs.push(dir);
  return { dir, cachePath: join(dir, "update-check.json") };
}

function writeCache(cachePath: string, checkedAt: number, latest: string): void {
  writeFileSync(cachePath, JSON.stringify({ checkedAt, latest }), "utf8");
}

/** Let the background refresh promise settle. */
function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
}

const NOW = 1_800_000_000_000;

function baseOptions(overrides: Partial<CheckForUpdateOptions> = {}): CheckForUpdateOptions & {
  warnings: string[];
} {
  const warnings: string[] = [];
  return {
    currentVersion: "2026.1202.102454",
    isTTY: true,
    now: () => NOW,
    fetchLatest: async () => null,
    warn: (message) => warnings.push(message),
    warnings,
    ...overrides,
  };
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("compareVersions", () => {
  const cases: Array<[string, string, number]> = [
    ["2026.1207.15345", "2026.1202.102454", 1],
    ["2026.1202.102454", "2026.1207.15345", -1],
    ["2026.1207.15345", "2026.1207.15345", 0],
    ["2026.1231.235959", "2027.101.10000", -1],
    ["not-a-version", "2026.1207.15345", 0],
  ];
  for (const [current, latest, expected] of cases) {
    it(`${current} vs ${latest} -> ${expected}`, () => {
      assert.equal(compareVersions(current, latest), expected);
    });
  }
});

describe("parseLatestVersion", () => {
  it("accepts the abbreviated packument's dist-tags.latest", () => {
    assert.equal(parseLatestVersion({ "dist-tags": { latest: "2026.1207.15345" } }), "2026.1207.15345");
  });
  for (const payload of [
    null,
    {},
    { "dist-tags": {} },
    { "dist-tags": { latest: 42 } },
    { "dist-tags": { latest: "not-a-version" } },
  ]) {
    it(`rejects ${JSON.stringify(payload)}`, () => {
      assert.equal(parseLatestVersion(payload), null);
    });
  }
});

describe("updateCheckFlags", () => {
  const cases: Array<[boolean | undefined, boolean | undefined, boolean, boolean]> = [
    [true, true, true, true],
    [true, false, true, false],
    [false, true, false, true],
    [undefined, undefined, false, false],
  ];
  for (const [json, isTTY, expectJson, expectTTY] of cases) {
    it(`json=${json} TTY=${isTTY} -> json=${expectJson} isTTY=${expectTTY}`, () => {
      assert.deepEqual(updateCheckFlags({ json }, isTTY), {
        json: expectJson,
        isTTY: expectTTY,
      });
    });
  }
});

describe("command-style exit", () => {
  it("lets the background refresh land after the command has finished", () => {
    const { cachePath } = freshCache();
    writeCache(cachePath, 0, "2026.1201.1");
    const fixture = fileURLToPath(new URL("./fixtures/update-exit.mjs", import.meta.url));

    const child = spawnSync(process.execPath, ["--import", "tsx", fixture, cachePath], {
      encoding: "utf8",
    });

    assert.equal(child.status, 0, child.stderr);
    const cached = JSON.parse(readFileSync(cachePath, "utf8"));
    assert.equal(cached.latest, "2026.1207.15345");
    assert.ok(cached.checkedAt > 0);
  });

  it("CLI entry never hard-exits in a way that would cancel that refresh", () => {
    const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    assert.doesNotMatch(source, /\bprocess\.exit\(/);
  });
});

describe("checkForUpdate gates", () => {
  it("does nothing on --json, even with a fresh newer cache", () => {
    const { cachePath } = freshCache();
    writeCache(cachePath, NOW - 1000, "2026.1207.15345");
    let fetched = 0;
    const opts = baseOptions({
      cachePath,
      json: true,
      fetchLatest: async () => { fetched++; return "2026.1208.1"; },
    });

    checkForUpdate(opts);

    assert.deepEqual(opts.warnings, []);
    assert.equal(fetched, 0, "machine-readable output must not trigger network work");
  });

  it("does nothing without a TTY", () => {
    const { cachePath } = freshCache();
    writeCache(cachePath, NOW - 1000, "2026.1207.15345");
    let fetched = 0;
    const opts = baseOptions({
      cachePath,
      isTTY: false,
      fetchLatest: async () => { fetched++; return "2026.1208.1"; },
    });

    checkForUpdate(opts);

    assert.deepEqual(opts.warnings, []);
    assert.equal(fetched, 0);
  });
});

describe("checkForUpdate with a fresh cache", () => {
  it("warns to stderr once, with the scoped package name", () => {
    const { cachePath } = freshCache();
    writeCache(cachePath, NOW - 1000, "2026.1207.15345");
    let fetched = 0;
    const opts = baseOptions({
      cachePath,
      fetchLatest: async () => { fetched++; return null; },
    });

    checkForUpdate(opts);

    assert.equal(opts.warnings.length, 1);
    assert.match(opts.warnings[0], /2026\.1207\.15345 可用（当前 2026\.1202\.102454）/);
    assert.match(opts.warnings[0], /npm install -g @id-verne\/bb-browser/);
    assert.equal(fetched, 0, "a fresh cache must not hit the network");
  });

  it("stays silent when versions are equal or the local build is ahead", () => {
    const { cachePath } = freshCache();
    for (const latest of ["2026.1202.102454", "2026.1201.1"]) {
      writeCache(cachePath, NOW - 1000, latest);
      const opts = baseOptions({ cachePath });
      checkForUpdate(opts);
      assert.deepEqual(opts.warnings, [], `unexpected warning for ${latest}`);
    }
  });
});

describe("update interval window (#199)", () => {
  it("defaults to a 6h window: 5h-old cache is fresh, 7h-old is stale", async () => {
    const fresh = freshCache();
    writeCache(fresh.cachePath, NOW - 5 * 60 * 60 * 1000, "2026.1207.15345");
    let fetched = 0;
    const freshOpts = baseOptions({
      cachePath: fresh.cachePath,
      fetchLatest: async () => { fetched++; return "2026.1208.1"; },
    });
    checkForUpdate(freshOpts);
    await flush();
    assert.equal(fetched, 0, "a 5h-old cache must not hit the network");
    assert.equal(freshOpts.warnings.length, 1, "a fresh newer cache warns immediately");

    const stale = freshCache();
    writeCache(stale.cachePath, NOW - 7 * 60 * 60 * 1000, "2026.1201.1");
    let staleFetched = 0;
    const staleOpts = baseOptions({
      cachePath: stale.cachePath,
      fetchLatest: async () => { staleFetched++; return "2026.1207.15345"; },
    });
    checkForUpdate(staleOpts);
    assert.equal(staleOpts.warnings.length, 0, "a stale entry is not warned about this run");
    await flush();
    assert.equal(staleFetched, 1, "a 7h-old cache refreshes in the background");
    assert.equal(JSON.parse(readFileSync(stale.cachePath, "utf8")).latest, "2026.1207.15345");
  });

  it("honours a custom intervalMs", async () => {
    const configPath = freshCache();
    writeCache(configPath.cachePath, NOW - 30 * 60 * 1000, "2026.1207.15345");
    let fetched = 0;
    const fresh = baseOptions({
      cachePath: configPath.cachePath,
      intervalMs: 60 * 60 * 1000,
      fetchLatest: async () => { fetched++; return "2026.1208.1"; },
    });
    checkForUpdate(fresh);
    await flush();
    assert.equal(fetched, 0, "30m-old cache is fresh under a 1h window");
    assert.equal(fresh.warnings.length, 1);

    const stale = freshCache();
    writeCache(stale.cachePath, NOW - 2 * 60 * 60 * 1000, "2026.1201.1");
    let staleFetched = 0;
    const opts = baseOptions({
      cachePath: stale.cachePath,
      intervalMs: 60 * 60 * 1000,
      fetchLatest: async () => { staleFetched++; return "2026.1207.15345"; },
    });
    checkForUpdate(opts);
    await flush();
    assert.equal(staleFetched, 1, "2h-old cache is stale under a 1h window");
    assert.equal(JSON.parse(readFileSync(stale.cachePath, "utf8")).latest, "2026.1207.15345");
  });

  it("a failed refresh still starts a full 6h window", async () => {
    const { cachePath } = freshCache();
    let now = NOW;
    let calls = 0;
    const failing = () => {
      calls++;
      return Promise.reject(new Error("ENOTFOUND"));
    };
    const runOnce = () => checkForUpdate(baseOptions({
      cachePath,
      now: () => now,
      fetchLatest: failing,
    }));

    runOnce();
    await flush();
    assert.equal(calls, 1);

    now = NOW + 5 * 60 * 60 * 1000;
    runOnce();
    await flush();
    assert.equal(calls, 1, "still inside the 6h window");

    now = NOW + 7 * 60 * 60 * 1000;
    runOnce();
    await flush();
    assert.equal(calls, 2, "past the 6h window the registry is retried");
  });
});

describe("checkForUpdate with a stale cache", () => {
  it("refreshes in the background and does not warn this run", async () => {
    const { cachePath } = freshCache();
    writeCache(cachePath, NOW - 25 * 60 * 60 * 1000, "2026.1201.1");
    const opts = baseOptions({
      cachePath,
      fetchLatest: async () => "2026.1207.15345",
    });

    checkForUpdate(opts);
    assert.deepEqual(opts.warnings, [], "the stale entry is not trustworthy enough to warn about");

    await flush();
    assert.deepEqual(JSON.parse(readFileSync(cachePath, "utf8")), {
      checkedAt: NOW,
      latest: "2026.1207.15345",
    });

    // Next invocation uses the refreshed cache and finally warns.
    const next = baseOptions({ cachePath });
    checkForUpdate(next);
    assert.equal(next.warnings.length, 1);
  });

  it("does not hammer the registry while the cache clock is ahead", async () => {
    const { cachePath } = freshCache();
    for (const skew of [10_000, 60_000, 5 * 60_000]) {
      writeCache(cachePath, NOW + skew, "2026.1207.15345");
      let calls = 0;
      for (let i = 0; i < 3; i++) {
        checkForUpdate(baseOptions({
          cachePath,
          fetchLatest: async () => { calls++; return "2026.1207.15345"; },
        }));
        await flush();
      }
      assert.equal(calls, 0, `future skew of ${skew}ms must not trigger a refresh`);
      assert.equal(JSON.parse(readFileSync(cachePath, "utf8")).checkedAt, NOW + skew);
    }
  });

  it("never awaits the registry on the calling command", () => {
    const { cachePath } = freshCache();
    const pending = new Promise<string | null>((resolve) => setTimeout(() => resolve(null), 200));
    const opts = baseOptions({ cachePath, fetchLatest: () => pending });

    const started = Date.now();
    checkForUpdate(opts);
    const elapsed = Date.now() - started;

    assert.ok(elapsed < 50, `checkForUpdate blocked for ${elapsed}ms`);
    assert.deepEqual(opts.warnings, []);
  });

  it("recovers from a corrupt cache file", async () => {
    const { cachePath } = freshCache();
    writeFileSync(cachePath, "{not json", "utf8");
    const opts = baseOptions({ cachePath, fetchLatest: async () => "2026.1207.15345" });

    checkForUpdate(opts);

    assert.deepEqual(opts.warnings, []);
    await flush();
    assert.equal(JSON.parse(readFileSync(cachePath, "utf8")).latest, "2026.1207.15345");
  });

  it("records a failed refresh so the registry is not retried every command", async () => {
    const { cachePath } = freshCache();
    let calls = 0;
    const failing = () => {
      calls++;
      return Promise.reject(new Error("ENOTFOUND"));
    };

    for (let i = 0; i < 3; i++) {
      checkForUpdate(baseOptions({ cachePath, fetchLatest: failing }));
      await flush();
    }

    assert.equal(calls, 1, "a failed refresh still starts the full window");
    assert.deepEqual(JSON.parse(readFileSync(cachePath, "utf8")), {
      checkedAt: NOW,
      latest: null,
    });
  });

  it("records a malformed registry response the same way as an offline one", async () => {
    const { cachePath } = freshCache();
    const opts = baseOptions({ cachePath, fetchLatest: async () => null });

    checkForUpdate(opts);
    await flush();

    assert.deepEqual(opts.warnings, []);
    assert.deepEqual(JSON.parse(readFileSync(cachePath, "utf8")), {
      checkedAt: NOW,
      latest: null,
    });
  });

  it("keeps the newer checkedAt when two processes refresh concurrently", async () => {
    const { cachePath } = freshCache();
    writeCache(cachePath, NOW + 1000, "2026.1207.15345");
    const opts = baseOptions({ cachePath, fetchLatest: async () => "2026.1208.1" });

    checkForUpdate(opts);
    await flush();

    assert.equal(JSON.parse(readFileSync(cachePath, "utf8")).checkedAt, NOW + 1000);
  });
});

describe("auto-update handoff", () => {
  it("calls onNewer for a fresh newer cache even under --json / non-TTY, silently", () => {
    for (const flags of [{ json: true, isTTY: true }, { json: false, isTTY: false }]) {
      const { cachePath } = freshCache();
      writeCache(cachePath, NOW - 1000, "2026.1207.15345");
      const seen: string[] = [];
      const opts = baseOptions({
        cachePath,
        ...flags,
        fetchLatest: async () => null,
        onNewer: (latest) => { seen.push(latest); return true; },
      });

      checkForUpdate(opts);

      assert.deepEqual(seen, ["2026.1207.15345"]);
      assert.deepEqual(opts.warnings, []);
    }
  });

  it("suppresses the manual hint when the auto-updater handles the newer version", () => {
    const { cachePath } = freshCache();
    writeCache(cachePath, NOW - 1000, "2026.1207.15345");
    const opts = baseOptions({
      cachePath,
      onNewer: () => true,
    });

    checkForUpdate(opts);
    assert.deepEqual(opts.warnings, []);
  });

  it("keeps the manual hint when the auto-updater cannot handle the install", () => {
    const { cachePath } = freshCache();
    writeCache(cachePath, NOW - 1000, "2026.1207.15345");
    const opts = baseOptions({
      cachePath,
      onNewer: () => false,
    });

    checkForUpdate(opts);
    assert.equal(opts.warnings.length, 1);
    assert.match(opts.warnings[0], /npm install -g @id-verne\/bb-browser/);
  });

  it("delegates stale non-TTY / --json refreshes to the detached worker without waiting", async () => {
    for (const flags of [{ json: true, isTTY: true }, { json: false, isTTY: false }]) {
      const { cachePath } = freshCache();
      writeCache(cachePath, NOW - 25 * 60 * 60 * 1000, "2026.1201.1");
      let fetched = 0;
      let spawned = 0;
      const opts = baseOptions({
        cachePath,
        ...flags,
        fetchLatest: async () => { fetched++; return "2026.1207.15345"; },
        onNewer: () => true,
        spawnRefresh: () => { spawned++; return true; },
      });

      checkForUpdate(opts);
      await flush();

      assert.equal(spawned, 1, "detached refresh must be requested");
      assert.equal(fetched, 0, "the foreground process must not touch the network");
      assert.equal(
        JSON.parse(readFileSync(cachePath, "utf8")).latest,
        "2026.1201.1",
        "cache stays untouched until the worker writes it",
      );
    }
  });

  it("does not spawn the refresh worker when auto-update is off (no onNewer)", async () => {
    const { cachePath } = freshCache();
    writeCache(cachePath, NOW - 25 * 60 * 60 * 1000, "2026.1201.1");
    let spawned = 0;
    let fetched = 0;
    const opts = baseOptions({
      cachePath,
      isTTY: false,
      fetchLatest: async () => { fetched++; return "2026.1207.15345"; },
      spawnRefresh: () => { spawned++; return true; },
    });

    checkForUpdate(opts);
    await flush();

    assert.equal(spawned, 0);
    assert.equal(fetched, 0);
  });

  it("triggers onNewer after a stale TTY background refresh", async () => {
    const { cachePath } = freshCache();
    writeCache(cachePath, NOW - 25 * 60 * 60 * 1000, "2026.1201.1");
    const seen: string[] = [];
    const opts = baseOptions({
      cachePath,
      fetchLatest: async () => "2026.1207.15345",
      onNewer: (latest) => { seen.push(latest); return true; },
    });

    checkForUpdate(opts);
    assert.deepEqual(seen, []);
    await flush();

    assert.deepEqual(seen, ["2026.1207.15345"]);
    assert.equal(JSON.parse(readFileSync(cachePath, "utf8")).latest, "2026.1207.15345");
    assert.deepEqual(opts.warnings, []);
  });
});

describe("runUpdateCheckWorker", () => {
  it("writes the fetched latest version to the cache", async () => {
    const { cachePath } = freshCache();
    await runUpdateCheckWorker({
      cachePath,
      now: () => NOW,
      fetchLatest: async () => "2026.1207.15345",
    });
    assert.deepEqual(JSON.parse(readFileSync(cachePath, "utf8")), {
      checkedAt: NOW,
      latest: "2026.1207.15345",
    });
  });

  it("records a failed worker refresh as a null window", async () => {
    const { cachePath } = freshCache();
    await runUpdateCheckWorker({
      cachePath,
      now: () => NOW,
      fetchLatest: async () => { throw new Error("ENOTFOUND"); },
    });
    assert.deepEqual(JSON.parse(readFileSync(cachePath, "utf8")), {
      checkedAt: NOW,
      latest: null,
    });
  });
});
