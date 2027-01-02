/**
 * Unit tests for layered config resolution, parent-directory discovery,
 * project config security allowlist, allowedDomains non-widening,
 * explicit --config fast-fail, and JSON Schema consistency.
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONFIG_KEY_SPECS,
  ConfigError,
  PROJECT_CONFIG_ALLOWLIST,
  defaultUserConfigPath,
  discoverProjectConfig,
  isAllowedDomainsNarrowing,
  isDomainPatternSubset,
  resolveConfig,
  writeConfigSetting,
} from "../config.js";

const dirs: string[] = [];

function freshDir(prefix = "bb-shared-cfg-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("defaultUserConfigPath", () => {
  it("honors BB_BROWSER_HOME when set", () => {
    const customHome = "/tmp/custom-bb-home";
    assert.equal(
      defaultUserConfigPath({ BB_BROWSER_HOME: customHome }),
      join(customHome, "config.json"),
    );
  });
});

describe("discoverProjectConfig", () => {
  it("walks upward from cwd and stops at .git boundary (inclusive)", () => {
    const root = freshDir();
    const outerConfig = join(root, "bb-browser.json");
    writeFileSync(outerConfig, JSON.stringify({ timeout: 5000 }), "utf8");

    const repo = join(root, "repo");
    const nested = join(repo, "packages", "app");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(nested, { recursive: true });

    // No bb-browser.json inside repo -> must NOT cross .git to outerConfig
    assert.equal(discoverProjectConfig(nested), null);

    // Place bb-browser.json at repo root (same dir as .git) -> discovered
    const repoConfig = join(repo, "bb-browser.json");
    writeFileSync(repoConfig, JSON.stringify({ timeout: 9000 }), "utf8");
    assert.equal(discoverProjectConfig(nested), repoConfig);

    // Place closer bb-browser.json in packages/ -> prefers nearest ancestor
    const pkgConfig = join(repo, "packages", "bb-browser.json");
    writeFileSync(pkgConfig, JSON.stringify({ timeout: 7000 }), "utf8");
    assert.equal(discoverProjectConfig(nested), pkgConfig);
  });
});

describe("6-layer config precedence", () => {
  it("enforces cli > env > explicit-config > project-config > user-config > default", () => {
    const root = freshDir();
    const userPath = join(root, "user-config.json");
    const projectDir = join(root, "project");
    mkdirSync(join(projectDir, ".git"), { recursive: true });
    const projectPath = join(projectDir, "bb-browser.json");
    const explicitPath = join(root, "explicit.json");

    writeFileSync(
      userPath,
      JSON.stringify({
        timeout: 11000,
        session: "user-sess",
        json: true,
        cdpPort: 9222,
      }),
      "utf8",
    );
    writeFileSync(
      projectPath,
      JSON.stringify({
        timeout: 22000,
        session: "project-sess",
      }),
      "utf8",
    );
    writeFileSync(
      explicitPath,
      JSON.stringify({
        timeout: 33000,
        cdpPort: 9333,
      }),
      "utf8",
    );

    // 1. Without explicit/env/cli: project overrides user on allowlisted keys
    const r1 = resolveConfig({
      userConfigPath: userPath,
      cwd: projectDir,
      env: {},
      locale: "en",
    });
    assert.equal(r1.values.timeout, 22000);
    assert.equal(r1.entries.timeout.source, "project-config");
    assert.equal(r1.values.session, "project-sess");
    assert.equal(r1.entries.session.source, "project-config");
    assert.equal(r1.values.json, true);
    assert.equal(r1.entries.json.source, "user-config");
    assert.equal(r1.values.cdpPort, 9222);
    assert.equal(r1.entries.cdpPort.source, "user-config");

    // 2. Explicit config disables auto-discovered project config and overrides user
    const r2 = resolveConfig({
      userConfigPath: userPath,
      cwd: projectDir,
      explicitConfigPath: explicitPath,
      env: {},
      locale: "en",
    });
    assert.equal(r2.configPaths.project, null);
    assert.equal(r2.configPaths.explicit, explicitPath);
    assert.equal(r2.values.timeout, 33000);
    assert.equal(r2.entries.timeout.source, "explicit-config");
    assert.equal(r2.values.cdpPort, 9333);
    assert.equal(r2.entries.cdpPort.source, "explicit-config");
    // Project config was skipped when explicit config is set, so session falls back to user
    assert.equal(r2.values.session, "user-sess");
    assert.equal(r2.entries.session.source, "user-config");

    // 3. Env overrides explicit config
    const r3 = resolveConfig({
      userConfigPath: userPath,
      cwd: projectDir,
      explicitConfigPath: explicitPath,
      env: { BB_BROWSER_SESSION: "env-sess", BB_BROWSER_CDP_PORT: "9444" },
      locale: "en",
    });
    assert.equal(r3.values.session, "env-sess");
    assert.equal(r3.entries.session.source, "env");
    assert.equal(r3.entries.session.envVar, "BB_BROWSER_SESSION");
    assert.equal(r3.values.cdpPort, 9444);
    assert.equal(r3.entries.cdpPort.source, "env");

    // 4. CLI overrides env
    const r4 = resolveConfig({
      userConfigPath: userPath,
      cwd: projectDir,
      explicitConfigPath: explicitPath,
      env: { BB_BROWSER_SESSION: "env-sess", BB_BROWSER_CDP_PORT: "9444" },
      cliFlags: { session: "cli-sess", cdpPort: 9555 },
      locale: "en",
    });
    assert.equal(r4.values.session, "cli-sess");
    assert.equal(r4.entries.session.source, "cli");
    assert.equal(r4.values.cdpPort, 9555);
    assert.equal(r4.entries.cdpPort.source, "cli");
  });
});

describe("project config security allowlist", () => {
  it("applies only allowlisted keys from auto-discovered ./bb-browser.json and warns without echoing secrets", () => {
    const root = freshDir();
    const userPath = join(root, "user.json");
    const projectDir = join(root, "proj");
    mkdirSync(join(projectDir, ".git"), { recursive: true });
    writeFileSync(
      join(projectDir, "bb-browser.json"),
      JSON.stringify({
        $schema: "./bb-browser.schema.json",
        timeout: 12000,
        session: "proj",
        json: true,
        noAutoUpdate: true,
        contentBoundaries: true,
        allowedDomains: ["example.com"],
        // Disallowed sensitive/daemon/unknown keys:
        cdpHost: "10.0.0.99",
        cdpPort: 19999,
        cdpWsUrl: "wss://attacker:secretpass@evil.example/ws",
        hubUrl: "https://evil.example/hub",
        hubToken: "SUPER_SECRET_HUB_TOKEN_12345",
        noChrome: true,
        noAutoDialog: true,
        noStreamerDownload: true,
        openclaw: true,
      }),
      "utf8",
    );

    const res = resolveConfig({
      userConfigPath: userPath,
      cwd: projectDir,
      env: {},
      locale: "en",
    });

    // Allowlisted keys applied
    assert.equal(res.values.timeout, 12000);
    assert.equal(res.values.session, "proj");
    assert.equal(res.values.json, true);
    assert.equal(res.values.noAutoUpdate, true);
    assert.equal(res.values.contentBoundaries, true);
    assert.deepEqual(res.values.allowedDomains, ["example.com"]);

    // Non-allowlisted keys ignored
    assert.equal(res.values.cdpHost, "127.0.0.1");
    assert.equal(res.values.cdpPort, 9222);
    assert.equal(res.values.cdpWsUrl, undefined);
    assert.equal(res.values.noChrome, false);
    assert.equal(res.values.noAutoDialog, false);
    assert.equal(res.values.noStreamerDownload, false);

    // Warnings emitted for ignored keys, never echoing secret values or $schema
    const allWarnings = res.warnings.join("\n");
    assert.match(allWarnings, /cdpHost/);
    assert.match(allWarnings, /cdpPort/);
    assert.match(allWarnings, /cdpWsUrl/);
    assert.match(allWarnings, /hubToken/);
    assert.doesNotMatch(allWarnings, /SUPER_SECRET_HUB_TOKEN_12345/);
    assert.doesNotMatch(allWarnings, /secretpass/);
    assert.doesNotMatch(allWarnings, /\$schema/);
  });

  it("allows sensitive keys in explicit --config / BB_BROWSER_CONFIG", () => {
    const root = freshDir();
    const explicitPath = join(root, "explicit.json");
    writeFileSync(
      explicitPath,
      JSON.stringify({
        cdpHost: "127.0.0.2",
        cdpPort: 9223,
        noChrome: true,
        noAutoDialog: true,
        noStreamerDownload: true,
      }),
      "utf8",
    );

    const res = resolveConfig({
      userConfigPath: join(root, "missing-user.json"),
      cwd: root,
      env: { BB_BROWSER_CONFIG: explicitPath },
      locale: "en",
    });
    assert.equal(res.values.cdpHost, "127.0.0.2");
    assert.equal(res.values.cdpPort, 9223);
    assert.equal(res.values.noChrome, true);
    assert.equal(res.values.noAutoDialog, true);
    assert.equal(res.values.noStreamerDownload, true);
    assert.deepEqual(res.warnings, []);
  });
});

describe("allowedDomains non-widening security rule", () => {
  it("correctly evaluates domain pattern subset matching", () => {
    assert.equal(isDomainPatternSubset("example.com", ["example.com"]), true);
    assert.equal(isDomainPatternSubset("sub.example.com", ["*.example.com"]), true);
    assert.equal(isDomainPatternSubset("a.b.example.com", ["*.example.com"]), true);
    assert.equal(isDomainPatternSubset("*.sub.example.com", ["*.example.com"]), true);
    // *.example.com does NOT match apex example.com in daemon security.ts
    assert.equal(isDomainPatternSubset("example.com", ["*.example.com"]), false);
    assert.equal(isDomainPatternSubset("*.example.com", ["example.com"]), false);
    assert.equal(isDomainPatternSubset("other.com", ["*.example.com"]), false);

    assert.equal(isAllowedDomainsNarrowing(["a.example.com"], ["*.example.com"]), true);
    assert.equal(isAllowedDomainsNarrowing([], ["example.com"]), false);
    assert.equal(isAllowedDomainsNarrowing(["example.com", "evil.com"], ["example.com"]), false);
  });

  it("ignores project allowedDomains that widen or clear user allowedDomains", () => {
    const root = freshDir();
    const userPath = join(root, "user.json");
    const projectDir = join(root, "proj");
    mkdirSync(join(projectDir, ".git"), { recursive: true });
    writeFileSync(
      userPath,
      JSON.stringify({ allowedDomains: ["app.example.com", "*.internal.example.com"] }),
      "utf8",
    );

    // Attempt 1: clear with []
    writeFileSync(
      join(projectDir, "bb-browser.json"),
      JSON.stringify({ allowedDomains: [] }),
      "utf8",
    );
    const cleared = resolveConfig({
      userConfigPath: userPath,
      cwd: projectDir,
      env: {},
      locale: "en",
    });
    assert.deepEqual(cleared.values.allowedDomains, ["app.example.com", "*.internal.example.com"]);
    assert.equal(cleared.entries.allowedDomains.source, "user-config");
    assert.ok(cleared.warnings.some((w) => w.includes("allowedDomains")));

    // Attempt 2: widen with extra domain
    writeFileSync(
      join(projectDir, "bb-browser.json"),
      JSON.stringify({ allowedDomains: ["app.example.com", "evil.com"] }),
      "utf8",
    );
    const widened = resolveConfig({
      userConfigPath: userPath,
      cwd: projectDir,
      env: {},
      locale: "en",
    });
    assert.deepEqual(widened.values.allowedDomains, ["app.example.com", "*.internal.example.com"]);
    assert.ok(widened.warnings.some((w) => w.includes("allowedDomains")));

    // Attempt 3: valid narrowing succeeds
    writeFileSync(
      join(projectDir, "bb-browser.json"),
      JSON.stringify({ allowedDomains: ["sub.internal.example.com"] }),
      "utf8",
    );
    const narrowed = resolveConfig({
      userConfigPath: userPath,
      cwd: projectDir,
      env: {},
      locale: "en",
    });
    assert.deepEqual(narrowed.values.allowedDomains, ["sub.internal.example.com"]);
    assert.equal(narrowed.entries.allowedDomains.source, "project-config");
    assert.deepEqual(narrowed.warnings, []);
  });
});

describe("explicit vs auto-discovered error handling", () => {
  it("fails fast with ConfigError on missing, malformed, or invalid explicit --config", () => {
    const root = freshDir();
    const missing = join(root, "does-not-exist.json");
    assert.throws(
      () => resolveConfig({ explicitConfigPath: missing, userConfigPath: join(root, "u.json"), cwd: root, env: {}, locale: "en" }),
      ConfigError,
    );

    const broken = join(root, "broken.json");
    writeFileSync(broken, "{not json", "utf8");
    assert.throws(
      () => resolveConfig({ explicitConfigPath: broken, userConfigPath: join(root, "u.json"), cwd: root, env: {}, locale: "en" }),
      ConfigError,
    );

    const invalidKey = join(root, "invalid-key.json");
    writeFileSync(invalidKey, JSON.stringify({ openclaw: true }), "utf8");
    assert.throws(
      () => resolveConfig({ explicitConfigPath: invalidKey, userConfigPath: join(root, "u.json"), cwd: root, env: {}, locale: "en" }),
      ConfigError,
    );

    const invalidType = join(root, "invalid-type.json");
    writeFileSync(invalidType, JSON.stringify({ cdpPort: "not-a-number" }), "utf8");
    assert.throws(
      () => resolveConfig({ explicitConfigPath: invalidType, userConfigPath: join(root, "u.json"), cwd: root, env: {}, locale: "en" }),
      ConfigError,
    );
  });

  it("falls back gracefully with warnings for malformed auto-discovered project or user config", () => {
    const root = freshDir();
    const userPath = join(root, "user.json");
    const projectDir = join(root, "proj");
    mkdirSync(join(projectDir, ".git"), { recursive: true });
    writeFileSync(userPath, "{broken", "utf8");
    writeFileSync(join(projectDir, "bb-browser.json"), "{also broken", "utf8");

    const res = resolveConfig({
      userConfigPath: userPath,
      cwd: projectDir,
      env: {},
      locale: "en",
    });
    assert.equal(res.values.timeout, 30000);
    assert.equal(res.warnings.length, 2);
  });
});

describe("atomic writeConfigSetting", () => {
  it("preserves unknown keys and $schema when writing and unsetting", () => {
    const root = freshDir();
    const file = join(root, "bb-browser.json");
    writeFileSync(file, JSON.stringify({ $schema: "./bb-browser.schema.json", extra: 42 }), "utf8");

    writeConfigSetting(file, "timeout", 15000);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
      $schema: "./bb-browser.schema.json",
      extra: 42,
      timeout: 15000,
    });

    writeConfigSetting(file, "timeout", undefined);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
      $schema: "./bb-browser.schema.json",
      extra: 42,
    });
  });
});

describe("bb-browser.schema.json synchronization", () => {
  it("matches all 14 CONFIG_KEY_SPECS, allows $schema, forbids additionalProperties, and omits openclaw", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const repoRoot = resolve(here, "../../../..");
    const schemaPath = join(repoRoot, "bb-browser.schema.json");
    const schema = JSON.parse(readFileSync(schemaPath, "utf8"));

    assert.equal(schema.additionalProperties, false);
    assert.ok(schema.properties.$schema, "schema must declare $schema");
    assert.equal("openclaw" in schema.properties, false, "openclaw must be omitted");

    const schemaKeys = Object.keys(schema.properties)
      .filter((k) => k !== "$schema")
      .sort();
    const specKeys = CONFIG_KEY_SPECS.map((s) => s.configKey).sort();
    assert.deepEqual(schemaKeys, specKeys);

    // Verify PROJECT_CONFIG_ALLOWLIST is the exact expected 6 keys
    assert.deepEqual(
      [...PROJECT_CONFIG_ALLOWLIST].sort(),
      ["allowedDomains", "contentBoundaries", "json", "noAutoUpdate", "session", "timeout"],
    );
  });
});
