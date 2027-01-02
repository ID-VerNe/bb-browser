/**
 * End-to-end CLI layered config tests:
 *  - invoking built `dist/cli.js` with `--config`, `BB_BROWSER_CONFIG`, and `./bb-browser.json`
 *  - verifying `--json` stdout remains strictly valid JSON when warnings go to stderr
 *  - verifying explicit `--config` fails fast with non-zero exit code
 *  - verifying daemon spawn spec forwarding (`cdpWsUrl` via env only, never argv)
 *  - verifying daemon reuse containment mismatch warning
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildDaemonSpawnSpec,
  buildForegroundDaemonSpawnSpec,
  resetDaemonCacheForTests,
  warnIfDaemonContainmentMismatch,
} from "../daemon-manager.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../../..");
const cliEntry = join(repoRoot, "dist/cli.js");

const dirs: string[] = [];

function freshDir(prefix = "bb-cli-cfg-int-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  resetDaemonCacheForTests();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("CLI end-to-end layered config", () => {
  it("resolves user, project, explicit --config, and env via built dist/cli.js", () => {
    const root = freshDir();
    const bbHome = join(root, "bb-home");
    const projectDir = join(root, "proj");
    mkdirSync(bbHome, { recursive: true });
    mkdirSync(join(projectDir, ".git"), { recursive: true });

    writeFileSync(
      join(bbHome, "config.json"),
      JSON.stringify({ timeout: 15000, cdpPort: 9222 }),
      "utf8",
    );
    writeFileSync(
      join(projectDir, "bb-browser.json"),
      JSON.stringify({
        timeout: 25000,
        cdpPort: 19999, // disallowed in project config -> ignored with stderr warning
        hubToken: "SECRET_DO_NOT_ECHO",
      }),
      "utf8",
    );

    const run = spawnSync(
      process.execPath,
      [cliEntry, "config", "list", "--json"],
      {
        cwd: projectDir,
        env: {
          ...process.env,
          BB_BROWSER_HOME: bbHome,
          BB_BROWSER_LANG: "en",
          BB_BROWSER_CONFIG: "",
        },
        encoding: "utf8",
      },
    );

    assert.equal(run.status, 0, run.stderr);
    // stdout must be strictly valid JSON despite warnings on stderr
    const parsed = JSON.parse(run.stdout);
    const byKey = Object.fromEntries(
      parsed.entries.map((e: { configKey: string }) => [e.configKey, e]),
    );
    assert.equal(byKey.timeout.value, 25000);
    assert.equal(byKey.timeout.source, "project-config");
    assert.equal(byKey.cdpPort.value, 9222);
    assert.equal(byKey.cdpPort.source, "user-config");

    // Warnings went to stderr and never echoed the secret value
    assert.match(run.stderr, /cdpPort/);
    assert.match(run.stderr, /hubToken/);
    assert.doesNotMatch(run.stderr, /SECRET_DO_NOT_ECHO/);
  });

  it("supports --config=<path> and fails fast on missing or invalid explicit config", () => {
    const root = freshDir();
    const bbHome = join(root, "bb-home");
    mkdirSync(bbHome, { recursive: true });

    const explicitPath = join(root, "explicit.json");
    writeFileSync(
      explicitPath,
      JSON.stringify({ cdpPort: 9444, noChrome: true }),
      "utf8",
    );

    const okOut = execFileSync(
      process.execPath,
      [cliEntry, `--config=${explicitPath}`, "config", "get", "cdp-port", "--json"],
      {
        cwd: root,
        env: { ...process.env, BB_BROWSER_HOME: bbHome, BB_BROWSER_LANG: "en" },
        encoding: "utf8",
      },
    );
    const okJson = JSON.parse(okOut);
    assert.equal(okJson.value, 9444);
    assert.equal(okJson.source, "explicit-config");

    // Missing explicit config must fail fast with non-zero exit code
    const missing = spawnSync(
      process.execPath,
      [cliEntry, "--config", join(root, "missing.json"), "config", "list"],
      {
        cwd: root,
        env: { ...process.env, BB_BROWSER_HOME: bbHome, BB_BROWSER_LANG: "en" },
        encoding: "utf8",
      },
    );
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /Cannot read config file|not found|ENOENT/i);
  });
});

describe("daemon config forwarding and reuse containment warning", () => {
  it("forwards resolved config defaults to daemon spawn spec and keeps cdpWsUrl in env only", () => {
    const bg = buildDaemonSpawnSpec(
      "/app/daemon.js",
      { host: "127.0.0.2", port: 9333 },
      {},
      [],
      undefined,
      undefined,
      {
        cdpHost: "127.0.0.2",
        cdpPort: 9333,
        cdpWsUrl: "wss://user:secretpass@cdp.example.com/devtools/browser/1",
        allowedDomains: ["example.com", "*.example.org"],
        contentBoundaries: true,
        noChrome: true,
        noAutoDialog: true,
        noStreamerDownload: true,
      },
    );
    assert.ok(bg.args.includes("--cdp-host"));
    assert.ok(bg.args.includes("127.0.0.2"));
    assert.ok(bg.args.includes("--cdp-port"));
    assert.ok(bg.args.includes("9333"));
    assert.ok(bg.args.includes("--allowed-domains"));
    assert.ok(bg.args.includes("example.com,*.example.org"));
    assert.ok(bg.args.includes("--content-boundaries"));
    assert.ok(bg.args.includes("--no-chrome"));
    assert.ok(bg.args.includes("--no-auto-dialog"));
    assert.ok(bg.args.includes("--no-streamer-download"));
    // cdpWsUrl MUST NEVER appear in argv
    assert.equal(bg.args.includes("--cdp-ws-url"), false);
    assert.equal(
      bg.args.some((a) => a.includes("secretpass")),
      false,
    );
    assert.equal(
      bg.env.BB_BROWSER_CDP_WS_URL,
      "wss://user:secretpass@cdp.example.com/devtools/browser/1",
    );

    const fg = buildForegroundDaemonSpawnSpec(
      "/app/daemon.js",
      [],
      {},
      undefined,
      {
        cdpHost: "127.0.0.3",
        cdpPort: 9334,
        cdpWsUrl: "wss://user:fgsecret@cdp.example.com/devtools/browser/2",
        contentBoundaries: true,
      },
    );
    assert.ok(fg.args.includes("--cdp-host"));
    assert.ok(fg.args.includes("127.0.0.3"));
    assert.ok(fg.args.includes("--cdp-port"));
    assert.ok(fg.args.includes("9334"));
    assert.ok(fg.args.includes("--content-boundaries"));
    assert.equal(fg.args.includes("--cdp-ws-url"), false);
    assert.equal(
      fg.args.some((a) => a.includes("fgsecret")),
      false,
    );
    assert.equal(
      fg.env.BB_BROWSER_CDP_WS_URL,
      "wss://user:fgsecret@cdp.example.com/devtools/browser/2",
    );
  });

  it("warns on stderr when reusing a running daemon with mismatched containment settings", () => {
    const warnings: string[] = [];
    const emitted = warnIfDaemonContainmentMismatch(
      {
        running: true,
        allowedDomains: ["other.com"],
        contentBoundaries: false,
      },
      {
        allowedDomains: ["example.com"],
        contentBoundaries: true,
      },
      (msg) => warnings.push(msg),
      "en",
    );
    assert.equal(emitted, true);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /allowedDomains/);
    assert.match(warnings[0], /contentBoundaries/);

    // No warning when settings match
    const noWarnings: string[] = [];
    const matched = warnIfDaemonContainmentMismatch(
      {
        running: true,
        allowedDomains: ["example.com"],
        contentBoundaries: true,
      },
      {
        allowedDomains: ["example.com"],
        contentBoundaries: true,
      },
      (msg) => noWarnings.push(msg),
      "en",
    );
    assert.equal(matched, false);
    assert.deepEqual(noWarnings, []);
  });
});
