import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  doctorCommand,
  formatDoctorTable,
  runDoctor,
  type DoctorDeps,
  type DoctorReport,
} from "../commands/doctor.js";

function makeHealthyDeps(overrides: Partial<DoctorDeps> = {}): DoctorDeps {
  const homeDir = "/tmp/test-bb-home";
  const communityDir = path.join(homeDir, "bb-sites");
  const communityGit = path.join(communityDir, ".git");
  const localSitesDir = path.join(homeDir, "sites");

  return {
    platform: "linux",
    arch: "x64",
    nodeVersion: "22.10.0",
    version: "2026.1202.102454",
    env: {},
    homeDir,
    daemonJsonPath: path.join(homeDir, "daemon.json"),
    readProcVersion: async () => "Linux version 6.6.0-generic (gcc)",
    checkHomeWritable: (dir) => ({ writable: true, exists: true, checkedPath: dir }),
    which: async (name) => (name === "unzip" ? "/usr/bin/unzip" : null),
    exists: (p) => p === communityGit,
    isDirectory: (p) => p === communityDir || p === localSitesDir,
    readTextFile: async () => null,
    resolveSystemBrowser: async () => "/usr/bin/google-chrome",
    probeCdpHttp: async () => ({ reachable: false }),
    probeWebSocket: async () => false,
    devToolsActivePortFiles: () => [],
    readDaemonJson: async () => null,
    isProcessAlive: () => false,
    getDaemonStatus: async () => null,
    findPortOccupant: async () => null,
    isDaemonAnswered: async () => false,
    getGitVersion: async () => "git version 2.43.0",
    ...overrides,
  };
}

function findCheck(report: DoctorReport, id: string) {
  const check = report.checks.find((c) => c.id === id);
  assert.ok(check, `Expected check '${id}' to be present`);
  return check;
}

describe("doctor command diagnostics", () => {
  it("passes on a healthy host with no running daemon or browser", async () => {
    const report = await runDoctor({}, makeHealthyDeps());

    assert.equal(report.ok, true);
    assert.equal(report.summary.fail, 0);
    assert.equal(report.version, "2026.1202.102454");
    assert.deepEqual(report.platform, {
      os: "linux",
      arch: "x64",
      nodeVersion: "v22.10.0",
      wsl2: false,
    });

    assert.equal(findCheck(report, "env.node").status, "pass");
    assert.equal(findCheck(report, "env.home").status, "pass");
    assert.equal(findCheck(report, "env.unzip").status, "pass");
    assert.equal(findCheck(report, "browser.binary").status, "pass");
    assert.equal(findCheck(report, "cdp.reachability").status, "warn");
    assert.equal(findCheck(report, "daemon.state").status, "pass");
    assert.equal(findCheck(report, "sites.git").status, "pass");
    assert.equal(findCheck(report, "sites.community").status, "pass");
    assert.equal(findCheck(report, "sites.local").status, "pass");
  });

  it("warns when browser binary is missing on a supported CfT platform", async () => {
    const report = await runDoctor(
      {},
      makeHealthyDeps({
        platform: "linux",
        arch: "x64",
        resolveSystemBrowser: async () => null,
      }),
    );

    const browser = findCheck(report, "browser.binary");
    assert.equal(browser.status, "warn");
    assert.match(browser.detail, /Chrome for Testing/);
    assert.ok(browser.hint);
    assert.equal(report.ok, true);
  });

  it("fails when browser binary is missing on unsupported platform win32/arm64", async () => {
    const report = await runDoctor(
      {},
      makeHealthyDeps({
        platform: "win32",
        arch: "arm64",
        resolveSystemBrowser: async () => null,
      }),
    );

    const browser = findCheck(report, "browser.binary");
    assert.equal(browser.status, "fail");
    assert.match(browser.detail, /win32\/arm64/);
    assert.ok(browser.hint);
    assert.equal(report.ok, false);
  });

  it("passes when cached Chrome for Testing binary exists", async () => {
    const homeDir = "/tmp/test-bb-home";
    const cachedChrome = path.join(homeDir, "browser", "chrome-linux64", "chrome");
    const versionFile = path.join(homeDir, "browser", "version");

    const report = await runDoctor(
      {},
      makeHealthyDeps({
        homeDir,
        resolveSystemBrowser: async () => null,
        exists: (p) => p === cachedChrome || p === path.join(homeDir, "bb-sites", ".git"),
        readTextFile: async (p) => (p === versionFile ? "149.0.7827.22\n" : null),
      }),
    );

    const browser = findCheck(report, "browser.binary");
    assert.equal(browser.status, "pass");
    assert.match(browser.detail, /Cached Chrome for Testing/);
    assert.match(browser.detail, /149\.0\.7827\.22/);
  });

  it("detects stale daemon.json with dead PID and free port", async () => {
    const homeDir = "/tmp/test-bb-home";
    const daemonJsonPath = path.join(homeDir, "daemon.json");
    const secretToken = "super-secret-bearer-token-12345";

    const report = await runDoctor(
      {},
      makeHealthyDeps({
        homeDir,
        daemonJsonPath,
        exists: (p) => p === daemonJsonPath || p === path.join(homeDir, "bb-sites", ".git"),
        readDaemonJson: async () => ({
          pid: 99999,
          host: "127.0.0.1",
          port: 19824,
          token: secretToken,
        }),
        isProcessAlive: () => false,
        findPortOccupant: async () => null,
      }),
    );

    const daemon = findCheck(report, "daemon.state");
    assert.equal(daemon.status, "warn");
    assert.match(daemon.detail, /Stale daemon\.json/);
    assert.match(daemon.detail, /99999/);
    assert.ok(!JSON.stringify(report).includes(secretToken), "must never leak bearer token");
  });

  it("detects orphan daemon occupying port 19824 without daemon.json", async () => {
    const report = await runDoctor(
      {},
      makeHealthyDeps({
        readDaemonJson: async () => null,
        findPortOccupant: async () => ({
          pid: 43210,
          killHint: "kill 43210  (sudo kill 43210 if permission denied)",
        }),
        isDaemonAnswered: async () => true,
      }),
    );

    const daemon = findCheck(report, "daemon.state");
    assert.equal(daemon.status, "fail");
    assert.match(daemon.detail, /Orphan bb-browser daemon/);
    assert.match(daemon.detail, /43210/);
    assert.match(daemon.hint ?? "", /kill 43210/);
    assert.equal(report.ok, false);
  });

  it("detects running daemon version mismatch, protocol mismatch, and disconnected CDP", async () => {
    const secretToken = "top-secret-token-xyz";
    const baseDaemonDeps = {
      readDaemonJson: async () => ({
        pid: 12345,
        host: "127.0.0.1",
        port: 19824,
        token: secretToken,
      }),
      isProcessAlive: () => true,
    };

    const versionMismatch = await runDoctor(
      {},
      makeHealthyDeps({
        ...baseDaemonDeps,
        version: "2026.1202.102454",
        getDaemonStatus: async () => ({
          running: true,
          version: "2026.0101.000000",
          protocolVersion: 1,
          cdpConnected: true,
        }),
      }),
    );
    assert.equal(findCheck(versionMismatch, "daemon.state").status, "warn");
    assert.match(findCheck(versionMismatch, "daemon.state").detail, /version mismatch/);
    assert.ok(!JSON.stringify(versionMismatch).includes(secretToken));

    const protocolMismatch = await runDoctor(
      {},
      makeHealthyDeps({
        ...baseDaemonDeps,
        version: "2026.1202.102454",
        getDaemonStatus: async () => ({
          running: true,
          version: "2026.1202.102454",
          protocolVersion: 99,
          cdpConnected: true,
        }),
      }),
    );
    assert.equal(findCheck(protocolMismatch, "daemon.state").status, "warn");
    assert.match(findCheck(protocolMismatch, "daemon.state").detail, /protocol mismatch/);

    const cdpDisconnected = await runDoctor(
      {},
      makeHealthyDeps({
        ...baseDaemonDeps,
        version: "2026.1202.102454",
        getDaemonStatus: async () => ({
          running: true,
          version: "2026.1202.102454",
          protocolVersion: 1,
          cdpConnected: false,
          cdpReconnecting: false,
        }),
      }),
    );
    assert.equal(findCheck(cdpDisconnected, "daemon.state").status, "fail");
    assert.match(findCheck(cdpDisconnected, "daemon.state").detail, /CDP is disconnected/);
    assert.equal(cdpDisconnected.ok, false);
  });

  it("fails CDP check for unreachable --cdp-host and prints WSL2 portproxy guidance", async () => {
    const report = await runDoctor(
      { cdpHost: "172.20.144.1", port: 9222 },
      makeHealthyDeps({
        readProcVersion: async () => "Linux version 5.15.153.1-microsoft-standard-WSL2",
        probeCdpHttp: async () => ({ reachable: false }),
      }),
    );

    assert.equal(report.ok, false);
    assert.equal(report.platform.wsl2, true);
    const cdp = findCheck(report, "cdp.reachability");
    assert.equal(cdp.status, "fail");
    assert.match(cdp.detail, /172\.20\.144\.1:9222/);
    assert.match(cdp.hint ?? "", /--remote-debugging-address=0\.0\.0\.0/);
    assert.match(cdp.hint ?? "", /netsh interface portproxy/);
  });

  it("falls back to DevToolsActivePort WebSocket probe for local CDP", async () => {
    const activeFile = "/tmp/DevToolsActivePort";
    const report = await runDoctor(
      {},
      makeHealthyDeps({
        probeCdpHttp: async () => ({ reachable: false }),
        devToolsActivePortFiles: () => [activeFile],
        readTextFile: async (p) => (p === activeFile ? "9222\n/devtools/browser/abc-123\n" : null),
        probeWebSocket: async (url) => url === "ws://127.0.0.1:9222/devtools/browser/abc-123",
      }),
    );

    const cdp = findCheck(report, "cdp.reachability");
    assert.equal(cdp.status, "pass");
    assert.match(cdp.detail, /DevToolsActivePort/);
  });

  it("sanitizes credentials and query params from BB_BROWSER_CDP_URL", async () => {
    const report = await runDoctor(
      {},
      makeHealthyDeps({
        env: { BB_BROWSER_CDP_URL: "http://user:supersecret@127.0.0.1:9222/json?token=abc123" },
        probeCdpHttp: async () => ({ reachable: false }),
      }),
    );

    const serialized = JSON.stringify(report);
    assert.ok(!serialized.includes("supersecret"), "must not leak URL password");
    assert.ok(!serialized.includes("abc123"), "must not leak URL query token");
    assert.equal(findCheck(report, "cdp.reachability").status, "fail");
  });

  it("warns when git or community site adapters are missing", async () => {
    const report = await runDoctor(
      {},
      makeHealthyDeps({
        getGitVersion: async () => null,
        isDirectory: () => false,
        exists: () => false,
      }),
    );

    const gitCheck = findCheck(report, "sites.git");
    assert.equal(gitCheck.status, "warn");
    assert.match(gitCheck.detail, /git not found/);
    assert.ok(gitCheck.hint);

    const communityCheck = findCheck(report, "sites.community");
    assert.equal(communityCheck.status, "warn");
    assert.match(communityCheck.hint ?? "", /bb-browser site update/);
  });

  it("fails environment checks for unsupported Node version or unwritable home", async () => {
    const report = await runDoctor(
      {},
      makeHealthyDeps({
        nodeVersion: "16.20.0",
        checkHomeWritable: (dir) => ({
          writable: false,
          exists: true,
          checkedPath: dir,
          reason: "EACCES",
        }),
        which: async () => null,
      }),
    );

    assert.equal(report.ok, false);
    assert.equal(findCheck(report, "env.node").status, "fail");
    assert.equal(findCheck(report, "env.home").status, "fail");
    assert.equal(findCheck(report, "env.unzip").status, "warn");
  });

  it("emits clean JSON output with --json and returns ok boolean", async () => {
    const lines: string[] = [];
    const ok = await doctorCommand(
      { json: true },
      makeHealthyDeps({ out: (line) => lines.push(line) }),
    );

    assert.equal(ok, true);
    assert.equal(lines.length, 1);

    const parsed = JSON.parse(lines[0]) as DoctorReport;
    assert.equal(parsed.ok, true);
    assert.equal(parsed.version, "2026.1202.102454");
    assert.equal(parsed.summary.total, parsed.checks.length);
    assert.equal(
      parsed.summary.pass + parsed.summary.warn + parsed.summary.fail,
      parsed.summary.total,
    );
  });

  it("renders a compact human-readable table with hints", async () => {
    const report = await runDoctor(
      { cdpHost: "127.0.0.1", port: 1 },
      makeHealthyDeps({ probeCdpHttp: async () => ({ reachable: false }) }),
    );

    const table = formatDoctorTable(report);
    assert.match(table, /bb-browser doctor/);
    assert.match(table, /STATUS\s+CHECK\s+DETAIL/);
    assert.match(table, /FAIL\s+cdp\.reachability/);
    assert.match(table, /hint:/);
    assert.match(table, /Summary: \d+ passed, \d+ warnings, 1 failed/);
  });
});
