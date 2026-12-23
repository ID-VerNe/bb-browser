/**
 * #199 — update-check interval settings (default 6h, configurable via
 * config.json / BB_BROWSER_UPDATE_INTERVAL). No test touches ~/.bb-browser.
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CliUsageError } from "../cli-errors.js";
import {
  DEFAULT_UPDATE_INTERVAL,
  DEFAULT_UPDATE_INTERVAL_MS,
  MAX_UPDATE_INTERVAL_MS,
  MIN_UPDATE_INTERVAL_MS,
  UPDATE_INTERVAL_ENV,
  UPDATE_INTERVAL_KEY,
  formatDuration,
  loadConfig,
  parseDuration,
  parseUpdateInterval,
  resolveUpdateInterval,
  writeUpdateInterval,
} from "../settings.js";

const dirs: string[] = [];

function freshConfigPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "bb-settings-"));
  dirs.push(dir);
  return join(dir, "config.json");
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;
const DAY = 24 * HOUR;

describe("update interval defaults", () => {
  it("defaults to 6h", () => {
    assert.equal(DEFAULT_UPDATE_INTERVAL_MS, 6 * HOUR);
    assert.equal(DEFAULT_UPDATE_INTERVAL, "6h");
    assert.equal(MIN_UPDATE_INTERVAL_MS, MINUTE);
    assert.equal(MAX_UPDATE_INTERVAL_MS, 30 * DAY);
    assert.equal(UPDATE_INTERVAL_KEY, "update-interval");
    assert.equal(UPDATE_INTERVAL_ENV, "BB_BROWSER_UPDATE_INTERVAL");
  });
});

describe("parseDuration", () => {
  const valid: Array<[string, number]> = [
    ["1m", MINUTE],
    ["30m", 30 * MINUTE],
    ["6h", 6 * HOUR],
    ["1d", DAY],
    ["30d", 30 * DAY],
    [" 12h ", 12 * HOUR],
    ["90m", 90 * MINUTE],
  ];
  for (const [raw, expected] of valid) {
    it(`parses ${JSON.stringify(raw)} -> ${expected}`, () => {
      assert.equal(parseDuration(raw), expected);
    });
  }

  for (const raw of [
    "",
    "6",
    "h",
    "0m",
    "0h",
    "-1h",
    "1.5h",
    "3w",
    "31d",
    "1s",
    "abc",
    "6 h",
    "99999999999999999999d",
  ]) {
    it(`rejects ${JSON.stringify(raw)}`, () => {
      assert.equal(parseDuration(raw), null);
    });
  }
});

describe("formatDuration / parseUpdateInterval", () => {
  it("formats canonical units", () => {
    assert.equal(formatDuration(MINUTE), "1m");
    assert.equal(formatDuration(90 * MINUTE), "90m");
    assert.equal(formatDuration(HOUR), "1h");
    assert.equal(formatDuration(6 * HOUR), "6h");
    assert.equal(formatDuration(DAY), "1d");
    assert.equal(formatDuration(2 * DAY), "2d");
    assert.equal(formatDuration(25 * HOUR), "25h");
  });

  it("returns canonical value and ms", () => {
    assert.deepEqual(parseUpdateInterval("60m"), { value: "1h", ms: HOUR });
    assert.deepEqual(parseUpdateInterval("12h"), { value: "12h", ms: 12 * HOUR });
  });

  it("throws CliUsageError for invalid values", () => {
    assert.throws(() => parseUpdateInterval("2w"), CliUsageError);
    assert.throws(() => parseUpdateInterval("0h"), CliUsageError);
  });
});

describe("config file", () => {
  it("treats a missing file as empty, non-corrupt", () => {
    const configPath = freshConfigPath();
    assert.deepEqual(loadConfig(configPath), {
      configPath,
      settings: {},
      corrupt: false,
    });
  });

  it("flags corrupt JSON and non-object files without throwing", () => {
    for (const content of ["{not json", "[]", "\"6h\"", ""]) {
      const configPath = freshConfigPath();
      writeFileSync(configPath, content, "utf8");
      const loaded = loadConfig(configPath);
      assert.equal(loaded.corrupt, true, `expected corrupt for ${JSON.stringify(content)}`);
      assert.deepEqual(loaded.settings, {});
    }
  });

  it("reads and canonicalizes updateInterval, reporting invalid values", () => {
    const configPath = freshConfigPath();
    writeFileSync(configPath, JSON.stringify({ updateInterval: "60m", other: 1 }), "utf8");
    assert.deepEqual(loadConfig(configPath).settings, { updateInterval: "1h" });

    writeFileSync(configPath, JSON.stringify({ updateInterval: "2w" }), "utf8");
    const invalid = loadConfig(configPath);
    assert.deepEqual(invalid.settings, {});
    assert.equal(invalid.invalidUpdateInterval, "2w");
    assert.equal(invalid.corrupt, false);

    writeFileSync(configPath, JSON.stringify({ updateInterval: 12 }), "utf8");
    assert.equal(loadConfig(configPath).invalidUpdateInterval, "12");
  });

  it("writes atomically, preserves unknown keys, and unsets cleanly", () => {
    const configPath = freshConfigPath();
    writeFileSync(configPath, JSON.stringify({ theme: "dark" }), "utf8");
    writeUpdateInterval("12h", configPath);
    assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), {
      theme: "dark",
      updateInterval: "12h",
    });

    writeUpdateInterval("60m", configPath);
    assert.equal(JSON.parse(readFileSync(configPath, "utf8")).updateInterval, "1h");

    writeUpdateInterval(undefined, configPath);
    assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), { theme: "dark" });
  });

  it("rejects invalid values before touching the file", () => {
    const configPath = freshConfigPath();
    assert.throws(() => writeUpdateInterval("nope", configPath), CliUsageError);
    assert.throws(() => readFileSync(configPath, "utf8"), /ENOENT/);
  });
});

describe("resolveUpdateInterval", () => {
  it("falls back to the 6h default", () => {
    const configPath = freshConfigPath();
    const resolved = resolveUpdateInterval({ configPath, env: {} });
    assert.equal(resolved.value, "6h");
    assert.equal(resolved.ms, DEFAULT_UPDATE_INTERVAL_MS);
    assert.equal(resolved.source, "default");
    assert.equal(resolved.default, "6h");
    assert.equal(resolved.warning, undefined);
  });

  it("uses config.json when present", () => {
    const configPath = freshConfigPath();
    writeUpdateInterval("12h", configPath);
    const resolved = resolveUpdateInterval({ configPath, env: {} });
    assert.equal(resolved.value, "12h");
    assert.equal(resolved.ms, 12 * HOUR);
    assert.equal(resolved.source, "config");
  });

  it("prefers the env var over config.json", () => {
    const configPath = freshConfigPath();
    writeUpdateInterval("12h", configPath);
    const resolved = resolveUpdateInterval({
      configPath,
      env: { [UPDATE_INTERVAL_ENV]: "30m" },
    });
    assert.equal(resolved.value, "30m");
    assert.equal(resolved.ms, 30 * MINUTE);
    assert.equal(resolved.source, "env");
  });

  it("ignores invalid env values with a warning and falls back to config", () => {
    const configPath = freshConfigPath();
    writeUpdateInterval("12h", configPath);
    const resolved = resolveUpdateInterval({
      configPath,
      env: { [UPDATE_INTERVAL_ENV]: "2w" },
    });
    assert.equal(resolved.value, "12h");
    assert.equal(resolved.source, "config");
    assert.match(resolved.warning ?? "", /BB_BROWSER_UPDATE_INTERVAL/);
  });

  it("treats an empty env var as unset", () => {
    const configPath = freshConfigPath();
    const resolved = resolveUpdateInterval({
      configPath,
      env: { [UPDATE_INTERVAL_ENV]: "  " },
    });
    assert.equal(resolved.source, "default");
    assert.equal(resolved.warning, undefined);
  });

  it("warns about corrupt config and invalid stored values but still resolves", () => {
    const configPath = freshConfigPath();
    writeFileSync(configPath, "{broken", "utf8");
    const corrupt = resolveUpdateInterval({ configPath, env: {} });
    assert.equal(corrupt.value, "6h");
    assert.equal(corrupt.source, "default");
    assert.match(corrupt.warning ?? "", /无法解析/);

    writeFileSync(configPath, JSON.stringify({ updateInterval: "2w" }), "utf8");
    const invalid = resolveUpdateInterval({ configPath, env: {} });
    assert.equal(invalid.value, "6h");
    assert.match(invalid.warning ?? "", /updateInterval/);
  });
});
