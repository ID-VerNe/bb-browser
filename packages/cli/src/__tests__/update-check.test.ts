/**
 * #38 — update awareness. The registry check is injected everywhere, so no
 * test touches ~/.bb-browser or the network.
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkForUpdate,
  compareVersions,
  parseLatestVersion,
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

  it("treats a future checkedAt as stale (clock skew)", async () => {
    const { cachePath } = freshCache();
    writeCache(cachePath, NOW + 60_000, "2026.1207.15345");
    const opts = baseOptions({ cachePath, fetchLatest: async () => "2026.1207.15345" });

    checkForUpdate(opts);

    assert.deepEqual(opts.warnings, []);
    await flush();
    assert.equal(JSON.parse(readFileSync(cachePath, "utf8")).checkedAt, NOW);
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

  it("stays silent when the registry is unreachable", async () => {
    const { cachePath } = freshCache();
    const opts = baseOptions({
      cachePath,
      fetchLatest: async () => { throw new Error("ENOTFOUND"); },
    });

    checkForUpdate(opts);
    await flush();

    assert.deepEqual(opts.warnings, []);
    assert.throws(() => readFileSync(cachePath));
  });

  it("does not write a cache entry for a malformed registry response", async () => {
    const { cachePath } = freshCache();
    const opts = baseOptions({ cachePath, fetchLatest: async () => null });

    checkForUpdate(opts);
    await flush();

    assert.throws(() => readFileSync(cachePath));
  });
});
