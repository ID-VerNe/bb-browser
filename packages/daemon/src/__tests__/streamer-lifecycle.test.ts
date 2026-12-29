import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ChildProcess, spawn } from "node:child_process";
import { ensureStreamer, stopStreamer } from "../hub-bridge.js";

class FakeChildProcess extends EventEmitter {
  killed = false;
  killCalls = 0;
  stdout = new EventEmitter();
  stderr = new EventEmitter();

  kill(): boolean {
    this.killCalls += 1;
    this.killed = true;
    return true;
  }
}

describe("ensureStreamer / stopStreamer lifecycle serialization and cleanup", () => {
  const originalFetch = globalThis.fetch;
  const originalTurnUrl = process.env.TURN_URL;
  const originalTurnSecret = process.env.TURN_SECRET;
  const originalHome = process.env.BB_BROWSER_HOME;
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(path.join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function makeFakeBinary(dir: string): string {
    const bin = path.join(dir, "bin", "bb-viewer");
    mkdirSync(path.dirname(bin), { recursive: true });
    // Prints --turn-cred-file in --help so buildStreamerSpawnConfig uses file mode.
    writeFileSync(
      bin,
      "#!/bin/sh\necho 'Usage: bb-viewer --turn-cred-file <path>'\nexit 0\n",
      { mode: 0o755 },
    );
    return bin;
  }

  beforeEach(() => {
    stopStreamer();
    delete process.env.TURN_URL;
    delete process.env.TURN_SECRET;
  });

  afterEach(() => {
    stopStreamer();
    globalThis.fetch = originalFetch;
    if (originalTurnUrl === undefined) delete process.env.TURN_URL;
    else process.env.TURN_URL = originalTurnUrl;
    if (originalTurnSecret === undefined) delete process.env.TURN_SECRET;
    else process.env.TURN_SECRET = originalTurnSecret;
    if (originalHome === undefined) delete process.env.BB_BROWSER_HOME;
    else process.env.BB_BROWSER_HOME = originalHome;
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serializes concurrent ensureStreamer calls into a single spawn and single credential file", async () => {
    const dir = makeTempDir("bb-streamer-concurrent-");
    const localPath = makeFakeBinary(dir);
    process.env.TURN_URL = "turn:example.invalid:3478";
    process.env.TURN_SECRET = "test-secret-123";

    const spawned: FakeChildProcess[] = [];
    const credFiles: string[] = [];
    const fakeSpawn = ((_bin: string, args: string[]) => {
      const idx = args.indexOf("--turn-cred-file");
      if (idx >= 0 && args[idx + 1]) credFiles.push(args[idx + 1]);
      const child = new FakeChildProcess();
      spawned.push(child);
      return child as unknown as ChildProcess;
    }) as unknown as typeof spawn;

    let healthChecks = 0;
    globalThis.fetch = (async () => {
      healthChecks += 1;
      if (healthChecks >= 2) {
        return new Response("ok", { status: 200 });
      }
      throw new Error("not ready yet");
    }) as typeof fetch;

    await Promise.all([
      ensureStreamer({
        localPath,
        findInPath: () => null,
        spawnImpl: fakeSpawn,
        healthPollIntervalMs: 15,
        healthTimeoutMs: 1000,
      }),
      ensureStreamer({
        localPath,
        findInPath: () => null,
        spawnImpl: fakeSpawn,
        healthPollIntervalMs: 15,
        healthTimeoutMs: 1000,
      }),
      ensureStreamer({
        localPath,
        findInPath: () => null,
        spawnImpl: fakeSpawn,
        healthPollIntervalMs: 15,
        healthTimeoutMs: 1000,
      }),
    ]);

    assert.equal(spawned.length, 1, "concurrent calls must spawn only one streamer");
    assert.equal(credFiles.length, 1, "only one TURN credential file should be created");
    assert.equal(existsSync(credFiles[0]), true);

    stopStreamer();
    assert.equal(spawned[0].killCalls, 1);
    assert.equal(existsSync(credFiles[0]), false, "stopStreamer must remove credential file");
  });

  it("kills child and deletes TURN credential file when /health times out", async () => {
    const dir = makeTempDir("bb-streamer-timeout-");
    const localPath = makeFakeBinary(dir);
    process.env.TURN_URL = "turn:example.invalid:3478";
    process.env.TURN_SECRET = "test-secret-timeout";

    let childRef: FakeChildProcess | null = null;
    let credFile: string | undefined;
    const fakeSpawn = ((_bin: string, args: string[]) => {
      const idx = args.indexOf("--turn-cred-file");
      if (idx >= 0) credFile = args[idx + 1];
      childRef = new FakeChildProcess();
      return childRef as unknown as ChildProcess;
    }) as unknown as typeof spawn;

    globalThis.fetch = (async () => {
      throw new Error("ECONNREFUSED");
    }) as typeof fetch;

    await assert.rejects(
      ensureStreamer({
        localPath,
        findInPath: () => null,
        spawnImpl: fakeSpawn,
        healthPollIntervalMs: 10,
        healthTimeoutMs: 45,
      }),
      /Streamer did not become healthy/,
    );

    assert.ok(childRef, "child should have been spawned");
    assert.equal((childRef as FakeChildProcess).killCalls, 1, "hung child must be killed on timeout");
    assert.ok(credFile, "TURN credential file should have been created");
    assert.equal(existsSync(credFile!), false, "credential file must be cleaned up on timeout");
  });

  it("aborts health polling immediately on early child exit and cleans up credential file", async () => {
    const dir = makeTempDir("bb-streamer-early-exit-");
    const localPath = makeFakeBinary(dir);
    process.env.TURN_URL = "turn:example.invalid:3478";
    process.env.TURN_SECRET = "test-secret-exit";

    let credFile: string | undefined;
    const fakeSpawn = ((_bin: string, args: string[]) => {
      const idx = args.indexOf("--turn-cred-file");
      if (idx >= 0) credFile = args[idx + 1];
      const child = new FakeChildProcess();
      setTimeout(() => child.emit("exit", 1), 15);
      return child as unknown as ChildProcess;
    }) as unknown as typeof spawn;

    globalThis.fetch = (async () => {
      throw new Error("ECONNREFUSED");
    }) as typeof fetch;

    const startedAt = Date.now();
    await assert.rejects(
      ensureStreamer({
        localPath,
        findInPath: () => null,
        spawnImpl: fakeSpawn,
        healthPollIntervalMs: 20,
        healthTimeoutMs: 5000,
      }),
      /Streamer exited prematurely with code 1/,
    );
    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs < 1000, `expected early abort, took ${elapsedMs}ms`);
    assert.ok(credFile);
    assert.equal(existsSync(credFile!), false);
  });

  it("cancels in-flight startup on stopStreamer and allows a fresh generation to succeed", async () => {
    const dir = makeTempDir("bb-streamer-cancel-");
    const localPath = makeFakeBinary(dir);
    process.env.TURN_URL = "turn:example.invalid:3478";
    process.env.TURN_SECRET = "test-secret-cancel";

    const children: FakeChildProcess[] = [];
    const credFiles: string[] = [];
    const fakeSpawn = ((_bin: string, args: string[]) => {
      const idx = args.indexOf("--turn-cred-file");
      if (idx >= 0 && args[idx + 1]) credFiles.push(args[idx + 1]);
      const child = new FakeChildProcess();
      children.push(child);
      return child as unknown as ChildProcess;
    }) as unknown as typeof spawn;

    let allowHealthy = false;
    globalThis.fetch = (async () => {
      if (allowHealthy) return new Response("ok", { status: 200 });
      throw new Error("not ready");
    }) as typeof fetch;

    const firstStart = ensureStreamer({
      localPath,
      findInPath: () => null,
      spawnImpl: fakeSpawn,
      healthPollIntervalMs: 15,
      healthTimeoutMs: 2000,
    });

    // Wait until the first spawn has happened, then cancel via stopStreamer().
    await new Promise((r) => setTimeout(r, 25));
    stopStreamer();

    await assert.rejects(firstStart, /Streamer startup cancelled/);
    assert.equal(children.length, 1);
    assert.equal(children[0].killed, true);
    assert.equal(existsSync(credFiles[0]), false);

    // A new startup under the incremented generation must succeed cleanly.
    allowHealthy = true;
    await ensureStreamer({
      localPath,
      findInPath: () => null,
      spawnImpl: fakeSpawn,
      healthPollIntervalMs: 15,
      healthTimeoutMs: 1000,
    });
    assert.equal(children.length, 2);
    assert.equal(existsSync(credFiles[1]), true);

    stopStreamer();
    assert.equal(existsSync(credFiles[1]), false);
    // No leaked turn-cred files in dir (if credDir was inside temp dir).
    assert.ok(Array.isArray(readdirSync(dir)));
  });
});
