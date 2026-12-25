import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveDaemonCli } from "../commands/daemon.js";
import { openBoundedDaemonLog, readRecentDaemonLogError } from "../daemon-manager.js";

describe("resolveDaemonCli", () => {
  it("maps lifecycle subcommands", () => {
    assert.deepEqual(resolveDaemonCli(["status"]), { kind: "status" });
    assert.deepEqual(resolveDaemonCli(["stop"]), { kind: "stop" });
    assert.deepEqual(resolveDaemonCli(["shutdown"]), { kind: "stop" });
    assert.deepEqual(resolveDaemonCli(["start"]), { kind: "start" });
  });

  it("keeps bare daemon as foreground run with no forwarded args", () => {
    assert.deepEqual(resolveDaemonCli([]), { kind: "run", args: [] });
  });

  it("strips --foreground and runs with the remaining daemon options", () => {
    assert.deepEqual(
      resolveDaemonCli(["--foreground", "--host", "127.0.0.1", "--port", "19824"]),
      { kind: "run", args: ["--host", "127.0.0.1", "--port", "19824"] },
    );
    assert.deepEqual(
      resolveDaemonCli(["--host", "0.0.0.0", "--foreground"]),
      { kind: "run", args: ["--host", "0.0.0.0"] },
    );
    assert.deepEqual(resolveDaemonCli(["--foreground"]), { kind: "run", args: [] });
  });

  it("supports `daemon run` as the foreground alias", () => {
    assert.deepEqual(
      resolveDaemonCli(["run", "--cdp-port", "19222"]),
      { kind: "run", args: ["--cdp-port", "19222"] },
    );
    assert.deepEqual(resolveDaemonCli(["run"]), { kind: "run", args: [] });
  });

  it("forwards daemon options when no subcommand is given", () => {
    assert.deepEqual(
      resolveDaemonCli(["--host", "127.0.0.1"]),
      { kind: "run", args: ["--host", "127.0.0.1"] },
    );
  });

  it("still recognizes subcommands when global flags are present", () => {
    // Positional list comes from the CLI parser, which already skipped the
    // global flags and their values.
    assert.deepEqual(resolveDaemonCli(["--json", "status"], ["status"]), { kind: "status" });
    assert.deepEqual(
      resolveDaemonCli(["--port", "19824", "status"], ["status"]),
      { kind: "status" },
    );
    assert.deepEqual(resolveDaemonCli(["--json", "stop"], ["stop"]), { kind: "stop" });
    assert.deepEqual(resolveDaemonCli(["--json", "run"], ["run"]), { kind: "run", args: [] });
  });

  it("strips CLI-only flags before forwarding daemon options", () => {
    assert.deepEqual(
      resolveDaemonCli(["--json", "--host", "127.0.0.1"], ["127.0.0.1"]),
      { kind: "run", args: ["--host", "127.0.0.1"] },
    );
    assert.deepEqual(
      resolveDaemonCli(["--json", "--jq", ".status", "run", "--cdp-port", "19222"], ["run", "19222"]),
      { kind: "run", args: ["--cdp-port", "19222"] },
    );
    assert.deepEqual(
      resolveDaemonCli(["--no-auto-update", "--foreground", "--port", "19977"], []),
      { kind: "run", args: ["--port", "19977"] },
    );
  });
});

describe("daemon CLI integration", () => {
  it("keeps status a read-only subcommand when global flags precede or follow it", (t) => {
    const entry = path.resolve(import.meta.dirname, "../../dist/index.js");
    if (!existsSync(entry)) {
      t.skip("build the CLI to run this end-to-end daemon dispatch check");
      return;
    }
    const home = mkdtempSync(path.join(tmpdir(), "bb-daemon-cli-test-"));
    try {
      const env = { ...process.env, BB_BROWSER_HOME: home, BB_BROWSER_NO_AUTO_UPDATE: "1" };
      for (const argv of [
        ["--no-auto-update", "--json", "daemon", "status"],
        ["daemon", "--no-auto-update", "--json", "status"],
      ]) {
        const result = spawnSync(process.execPath, [entry, ...argv], {
          encoding: "utf8",
          timeout: 30000,
          env,
        });
        assert.equal(result.status, 0, `${argv.join(" ")} failed:\n${result.stderr}`);
        assert.equal(
          JSON.parse(result.stdout.trim()).running,
          false,
          `${argv.join(" ")} should run daemon status, not launch a foreground daemon`,
        );
        assert.equal(existsSync(path.join(home, "daemon.json")), false);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("surfaces recent daemon.log startup errors (with secrets redacted) when daemon is not running", (t) => {
    const entry = path.resolve(import.meta.dirname, "../../dist/index.js");
    if (!existsSync(entry)) {
      t.skip("build the CLI to run this end-to-end daemon status check");
      return;
    }
    const home = mkdtempSync(path.join(tmpdir(), "bb-daemon-status-log-"));
    try {
      const logPath = path.join(home, "daemon.log");
      writeFileSync(
        logPath,
        [
          "[Daemon] Auth token: super-secret-token-xyz",
          "[Daemon] Failed to write daemon.json: EACCES: permission denied",
        ].join("\n"),
        "utf8",
      );
      const env = { ...process.env, BB_BROWSER_HOME: home, BB_BROWSER_NO_AUTO_UPDATE: "1" };

      const jsonRun = spawnSync(process.execPath, [entry, "--no-auto-update", "--json", "daemon", "status"], {
        encoding: "utf8",
        timeout: 30000,
        env,
      });
      assert.equal(jsonRun.status, 0, jsonRun.stderr);
      const parsed = JSON.parse(jsonRun.stdout.trim()) as {
        running: boolean;
        logFile?: string;
        lastError?: string;
      };
      assert.equal(parsed.running, false);
      assert.equal(parsed.logFile, logPath);
      assert.match(parsed.lastError ?? "", /EACCES: permission denied/);
      assert.ok(!jsonRun.stdout.includes("super-secret-token-xyz"));

      const textRun = spawnSync(process.execPath, [entry, "--no-auto-update", "daemon", "status"], {
        encoding: "utf8",
        timeout: 30000,
        env,
      });
      assert.equal(textRun.status, 0, textRun.stderr);
      assert.match(textRun.stdout, /Daemon not running/);
      assert.match(textRun.stdout, /EACCES: permission denied/);
      assert.match(textRun.stdout, /daemon\.log/);
      assert.ok(!textRun.stdout.includes("super-secret-token-xyz"));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("bounded daemon.log helpers", () => {
  it("rotates previous non-empty daemon.log to daemon.log.1 and truncates active log", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bb-daemon-log-rotate-"));
    try {
      const logPath = path.join(dir, "daemon.log");
      writeFileSync(logPath, "first-run-error\n", "utf8");

      const opened = openBoundedDaemonLog(logPath);
      assert.ok("fd" in opened, "should open bounded log file");
      closeSync(opened.fd);

      assert.equal(readFileSync(logPath, "utf8"), "", "active daemon.log must be truncated on restart");
      assert.equal(readFileSync(`${logPath}.1`, "utf8"), "first-run-error\n", "previous log rotated to .1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("redacts auth tokens when reading recent daemon.log errors", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bb-daemon-log-redact-"));
    try {
      const logPath = path.join(dir, "daemon.log");
      writeFileSync(
        logPath,
        "[Daemon] Auth token: secret-abc-123\n[Daemon] Failed with Authorization: Bearer secret-def-456\n",
        "utf8",
      );
      const err = readRecentDaemonLogError(logPath);
      assert.ok(err);
      assert.ok(!err.includes("secret-abc-123"));
      assert.ok(!err.includes("secret-def-456"));
      assert.match(err, /Authorization: <redacted>/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
