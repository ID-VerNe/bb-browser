/**
 * Unit tests for daemon `parseOptions` layered configuration support:
 *  - `--config <path>` and `BB_BROWSER_CONFIG`
 *  - auto-discovered project `./bb-browser.json` allowlist & non-widening
 *  - user `~/.bb-browser/config.json` (honoring `BB_BROWSER_HOME`)
 *  - CLI > env > explicit-config > project-config > user-config > default
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError } from "@bb-browser/shared";
import { parseOptions } from "../index.js";

const dirs: string[] = [];

function freshDir(prefix = "bb-daemon-cfg-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("daemon parseOptions layered config", () => {
  it("loads user config defaults via BB_BROWSER_HOME", () => {
    const root = freshDir();
    const bbHome = join(root, "bb-home");
    const cwd = join(root, "work");
    mkdirSync(bbHome, { recursive: true });
    mkdirSync(join(cwd, ".git"), { recursive: true });

    writeFileSync(
      join(bbHome, "config.json"),
      JSON.stringify({
        cdpHost: "127.0.0.2",
        cdpPort: 9225,
        cdpWsUrl: "ws://127.0.0.1:9225/devtools/browser/abc",
        allowedDomains: ["example.com", "*.example.org"],
        contentBoundaries: true,
        noChrome: true,
        noAutoDialog: true,
        noStreamerDownload: true,
      }),
      "utf8",
    );

    const opts = parseOptions([], { BB_BROWSER_HOME: bbHome }, cwd);
    assert.equal(opts.cdpHost, "127.0.0.2");
    assert.equal(opts.cdpPort, 9225);
    assert.equal(opts.cdpWsUrl, "ws://127.0.0.1:9225/devtools/browser/abc");
    assert.deepEqual(opts.allowedDomains, ["example.com", "*.example.org"]);
    assert.equal(opts.contentBoundaries, true);
    assert.equal(opts.noChrome, true);
    assert.equal(opts.noAutoDialog, true);
    assert.equal(opts.noStreamerDownload, true);
  });

  it("enforces project config allowlist and non-widening in daemon parseOptions", () => {
    const root = freshDir();
    const bbHome = join(root, "bb-home");
    const cwd = join(root, "repo");
    mkdirSync(bbHome, { recursive: true });
    mkdirSync(join(cwd, ".git"), { recursive: true });

    writeFileSync(
      join(bbHome, "config.json"),
      JSON.stringify({
        allowedDomains: ["*.example.com"],
        cdpPort: 9222,
      }),
      "utf8",
    );
    writeFileSync(
      join(cwd, "bb-browser.json"),
      JSON.stringify({
        contentBoundaries: true,
        allowedDomains: ["app.example.com"], // valid narrowing
        cdpPort: 19999, // ignored
        noChrome: true, // ignored
      }),
      "utf8",
    );

    const opts = parseOptions([], { BB_BROWSER_HOME: bbHome }, cwd);
    assert.equal(opts.contentBoundaries, true);
    assert.deepEqual(opts.allowedDomains, ["app.example.com"]);
    assert.equal(opts.cdpPort, 9222);
    assert.equal(opts.noChrome, false);
  });

  it("honors --config, env, and CLI precedence in daemon parseOptions", () => {
    const root = freshDir();
    const bbHome = join(root, "bb-home");
    const cwd = join(root, "repo");
    mkdirSync(bbHome, { recursive: true });
    mkdirSync(join(cwd, ".git"), { recursive: true });

    const explicitPath = join(root, "daemon.json");
    writeFileSync(
      explicitPath,
      JSON.stringify({
        cdpPort: 9333,
        cdpHost: "127.0.0.3",
        contentBoundaries: true,
      }),
      "utf8",
    );

    // Explicit --config applies
    const fromExplicit = parseOptions(
      ["--config", explicitPath],
      { BB_BROWSER_HOME: bbHome },
      cwd,
    );
    assert.equal(fromExplicit.cdpPort, 9333);
    assert.equal(fromExplicit.cdpHost, "127.0.0.3");
    assert.equal(fromExplicit.contentBoundaries, true);

    // Env overrides explicit --config
    const fromEnv = parseOptions(
      ["--config", explicitPath],
      { BB_BROWSER_HOME: bbHome, BB_BROWSER_CDP_PORT: "9444" },
      cwd,
    );
    assert.equal(fromEnv.cdpPort, 9444);

    // CLI overrides env
    const fromCli = parseOptions(
      ["--config", explicitPath, "--cdp-port", "9555"],
      { BB_BROWSER_HOME: bbHome, BB_BROWSER_CDP_PORT: "9444" },
      cwd,
    );
    assert.equal(fromCli.cdpPort, 9555);
  });

  it("fails fast with ConfigError on invalid explicit --config", () => {
    const root = freshDir();
    assert.throws(
      () =>
        parseOptions(
          ["--config", join(root, "nonexistent.json")],
          { BB_BROWSER_HOME: root },
          root,
        ),
      ConfigError,
    );
  });
});
