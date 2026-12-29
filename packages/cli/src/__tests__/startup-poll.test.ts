/**
 * waitForDaemonReady (#295): live two-phase polling, early process exit,
 * phase budgets, terminal failure, and backward compatibility with daemons
 * that omit startupPhase. Uses a tiny real HTTP server for /status.
 */

import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DaemonInfo } from "@bb-browser/shared";
import {
  DaemonStartupError,
  setProtocolWarningSuppressed,
  waitForDaemonReady,
} from "../daemon-manager.js";

let server: Server;
let port = 0;
let bodies: Array<Record<string, unknown>> = [];
let fallbackBody: Record<string, unknown> = { running: true };
let requestCount = 0;

function listen(s: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => resolve((s.address() as AddressInfo).port));
  });
}

before(async () => {
  setProtocolWarningSuppressed(true);
  server = http.createServer((req, res) => {
    if (req.url !== "/status") {
      res.writeHead(404).end();
      return;
    }
    requestCount++;
    const body = bodies.shift() ?? fallbackBody;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  });
  port = await listen(server);
});

after(async () => {
  await new Promise((r) => server.close(r));
});

function info(): DaemonInfo {
  return {
    pid: 1234,
    host: "127.0.0.1",
    port,
    token: "t",
  } as unknown as DaemonInfo;
}

const fast = { pollIntervalMs: 1, hardTimeoutMs: 5_000 };

beforeEach(() => {
  requestCount = 0;
  bodies = [];
  fallbackBody = { running: true };
});

describe("waitForDaemonReady phase transitions", () => {
  it("keeps polling through downloading/connecting and resolves on ready", async () => {
    bodies = [
      { running: true, startupPhase: "downloading", logFile: "/tmp/d.log" },
      { running: true, startupPhase: "launching" },
      { running: true, startupPhase: "connecting" },
      { running: true, startupPhase: "ready", cdpConnected: true },
    ];
    const result = await waitForDaemonReady({ info: info(), ...fast });
    assert.equal(result.port, port);
    assert.ok(requestCount >= 4);
  });

  it("treats a pre-#295 daemon (no startupPhase) as ready as soon as running", async () => {
    bodies = [{ running: true, cdpConnected: false }];
    const result = await waitForDaemonReady({ info: info(), ...fast });
    assert.equal(result.port, port);
    assert.equal(requestCount, 1);
  });

  it("throws immediately on terminal failed phase with the log path", async () => {
    bodies = [
      {
        running: true,
        startupPhase: "failed",
        lastError: "Chrome launch failed: ENOENT",
        logFile: "/tmp/failed.log",
      },
    ];
    await assert.rejects(
      waitForDaemonReady({ info: info(), ...fast }),
      (error: unknown) => {
        assert.ok(error instanceof DaemonStartupError);
        assert.equal(error.phase, "failed");
        assert.equal(error.logFile, "/tmp/failed.log");
        assert.match(error.message, /Chrome launch failed: ENOENT/);
        assert.match(error.message, /排查命令：bb-browser daemon status/);
        return true;
      },
    );
  });

  it("detects early child exit and embeds a redacted log tail", async () => {
    const logFile = path.join(
      os.tmpdir(),
      `bb-startup-poll-${process.pid}-${Date.now()}.log`,
    );
    writeFileSync(
      logFile,
      [
        "starting",
        "Authorization: Bearer DEADBEEFSECRET1234567890",
        "fatal: boom",
      ].join("\n"),
    );
    const child = { exitCode: 1, signalCode: null } as unknown as NonNullable<
      Parameters<typeof waitForDaemonReady>[0]["child"]
    >;

    await assert.rejects(
      waitForDaemonReady({ info: info(), child, logFile, ...fast }),
      (error: unknown) => {
        assert.ok(error instanceof DaemonStartupError);
        assert.equal(error.exitCode, 1);
        assert.doesNotMatch(error.message, /DEADBEEFSECRET1234567890/);
        assert.match(error.message, /Bearer <redacted>/);
        assert.match(error.message, /fatal: boom/);
        return true;
      },
    );
  });

  it("does not treat an undefined exitCode/signalCode (minimal spawn stub) as an exit", async () => {
    // Test doubles for spawn() may return an object without exit fields; only
    // a concrete number/string means the process terminated.
    bodies = [{ running: true, startupPhase: "ready", cdpConnected: true }];
    const child = { unref() {} } as unknown as NonNullable<
      Parameters<typeof waitForDaemonReady>[0]["child"]
    >;
    const result = await waitForDaemonReady({ info: info(), child, ...fast });
    assert.equal(result.port, port);
    assert.equal(requestCount, 1);
  });

  it("enforces a per-phase budget and reports the stalled phase", async () => {
    fallbackBody = { running: true, startupPhase: "downloading" };
    let t = 0;
    await assert.rejects(
      waitForDaemonReady({
        info: info(),
        pollIntervalMs: 1,
        hardTimeoutMs: 60_000,
        phaseBudgets: { downloading: 5 },
        now: () => t,
        sleep: async () => {
          t += 100;
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof DaemonStartupError);
        assert.equal(error.phase, "downloading");
        assert.match(error.message, /下载 Chrome for Testing/);
        return true;
      },
    );
  });

  it("enforces the overall hard timeout when a phase stalls", async () => {
    // A phase with its per-phase budget disabled (0) and a tiny overall
    // deadline exercises the hard backstop.
    fallbackBody = { running: true, startupPhase: "connecting" };
    let t = 0;
    await assert.rejects(
      waitForDaemonReady({
        info: info(),
        pollIntervalMs: 1,
        hardTimeoutMs: 20,
        phaseBudgets: { connecting: 0 },
        now: () => t,
        sleep: async () => {
          t += 100;
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof DaemonStartupError);
        assert.match(error.message, /未完成启动/);
        return true;
      },
    );
  });
});
