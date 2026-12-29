import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveDaemonCli, startCommand, statusCommand } from "../commands/daemon.js";

describe("resolveDaemonCli", () => {
  it("maps lifecycle subcommands", () => {
    assert.deepEqual(resolveDaemonCli(["status"]), { kind: "status" });
    assert.deepEqual(resolveDaemonCli(["stop"]), { kind: "stop" });
    assert.deepEqual(resolveDaemonCli(["shutdown"]), { kind: "stop" });
    assert.deepEqual(resolveDaemonCli(["start"]), { kind: "start", args: [] });
  });

  it("preserves daemon options after `daemon start` and strips CLI-only flags", () => {
    assert.deepEqual(
      resolveDaemonCli([
        "start",
        "--allowed-domains",
        "example.com,*.example.com",
        "--content-boundaries",
      ]),
      {
        kind: "start",
        args: ["--allowed-domains", "example.com,*.example.com", "--content-boundaries"],
      },
    );
    assert.deepEqual(
      resolveDaemonCli(
        ["--json", "--no-auto-update", "start", "--content-boundaries", "--jq", ".running"],
        ["start"],
      ),
      { kind: "start", args: ["--content-boundaries"] },
    );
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
});

describe("statusCommand browser mode and CDP output", () => {
  async function runStatus(status: Record<string, unknown> | null): Promise<string> {
    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (...parts: unknown[]) => { logs.push(parts.map(String).join(" ")); };
    try {
      await statusCommand({
        getStatus: async () => status as never,
        readDaemonInfo: async () => ({ host: "127.0.0.1", port: 19824, pid: 1234, token: "t" }),
      });
    } finally {
      console.log = originalLog;
    }
    return logs.join("\n");
  }

  it("prints CDP endpoint, external browser mode, and profile dir when connected", async () => {
    const out = await runStatus({
      running: true,
      cdpConnected: true,
      cdpHost: "127.0.0.1",
      cdpPort: 9222,
      chrome: {
        managed: false,
        ownership: "external",
        userDataDir: "/Users/me/Library/Application Support/Google/Chrome",
      },
      tabs: 2,
    });
    assert.match(out, /CDP endpoint:\s+127\.0\.0\.1:9222/);
    assert.match(out, /Browser mode:\s+external \(personal\/external\)/);
    assert.match(out, /Profile dir:\s+\/Users\/me\/Library\/Application Support\/Google\/Chrome/);
  });

  it("prints detached and child managed browser modes", async () => {
    for (const ownership of ["detached", "child"] as const) {
      const out = await runStatus({
        running: true,
        cdpConnected: true,
        cdpHost: "127.0.0.1",
        cdpPort: 19825,
        chrome: {
          managed: true,
          ownership,
          userDataDir: "/home/u/.bb-browser/browser/user-data",
        },
        tabs: 1,
      });
      assert.match(out, /CDP endpoint:\s+127\.0\.0\.1:19825/);
      assert.match(out, new RegExp(`Browser mode:\\s+${ownership} \\(managed profile\\)`));
      assert.match(out, /Profile dir:\s+\/home\/u\/\.bb-browser\/browser\/user-data/);
    }
  });

  it("uses neutral wording when a detached profile is unreachable and stopped", async () => {
    const out = await runStatus({
      running: true,
      cdpConnected: false,
      cdpReconnecting: true,
      cdpEverConnected: true,
      chrome: {
        managed: true,
        ownership: "detached",
        state: "stopped",
        lastExit: null,
        launchCommand: '& "C:\\chrome\\chrome.exe" --remote-debugging-port=9222',
      },
    });
    assert.match(out, /专用 Chrome 已关闭或当前不再可达（不会自动重开）/);
    assert.match(out, /下次执行 bb-browser 命令时会重新启动浏览器/);
    assert.doesNotMatch(out, /窗口已关闭/);
    assert.doesNotMatch(out, /正在自动重启/);
  });

  it("explains that a child Chrome closed during startup stays stopped", async () => {
    const out = await runStatus({
      running: true,
      cdpConnected: false,
      cdpReconnecting: false,
      cdpEverConnected: false,
      chrome: {
        managed: true,
        ownership: "child",
        state: "stopped",
        launchAttempts: 1,
        lastExit: { code: 0, signal: null },
        launchCommand: '& "C:\\chrome\\chrome.exe" --remote-debugging-port=9222',
      },
    });
    assert.match(out, /专用 Chrome 窗口已关闭（不会自动重开）/);
    assert.match(out, /下次执行 bb-browser 命令时会重新启动浏览器/);
    assert.doesNotMatch(out, /正在自动重启/);
  });

  it("keeps the explicit window-close wording for a clean child exit", async () => {
    const out = await runStatus({
      running: true,
      cdpConnected: false,
      cdpReconnecting: false,
      cdpEverConnected: true,
      chrome: {
        managed: true,
        ownership: "child",
        state: "stopped",
        lastExit: { code: 0, signal: null },
        launchCommand: '& "C:\\chrome\\chrome.exe" --remote-debugging-port=9222',
      },
    });
    assert.match(out, /专用 Chrome 窗口已关闭（不会自动重开）/);
    assert.match(out, /下次执行 bb-browser 命令时会重新启动浏览器/);
  });

  it("prints active allowedDomains and contentBoundaries in statusCommand and startCommand", async () => {
    const out = await runStatus({
      running: true,
      cdpConnected: true,
      allowedDomains: ["example.com", "*.example.com"],
      contentBoundaries: true,
      tabs: [],
    });
    assert.match(out, /Allowed domains:\s+example\.com, \*\.example\.com/);
    assert.match(out, /Content boundaries:\s+enabled/);

    const logs: string[] = [];
    const originalLog = console.log;
    let forwardedArgs: readonly string[] | undefined;
    console.log = (...parts: unknown[]) => { logs.push(parts.map(String).join(" ")); };
    try {
      await startCommand({
        daemonArgs: ["--allowed-domains", "example.com", "--content-boundaries"],
        ensureDaemonFn: async (opts) => {
          forwardedArgs = opts?.daemonArgs;
        },
        getStatus: async () => ({
          running: true,
          cdpConnected: true,
          allowedDomains: ["example.com"],
          contentBoundaries: true,
          tabs: [],
        }),
      });
    } finally {
      console.log = originalLog;
    }
    assert.deepEqual(forwardedArgs, ["--allowed-domains", "example.com", "--content-boundaries"]);
    const startOut = logs.join("\n");
    assert.match(startOut, /Daemon started/);
    assert.match(startOut, /Allowed domains:\s+example\.com/);
    assert.match(startOut, /Content boundaries:\s+enabled/);
  });
});
