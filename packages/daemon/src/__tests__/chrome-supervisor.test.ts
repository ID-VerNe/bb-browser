import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import {
  buildChromeLaunchCommand,
  describeChromeUnavailable,
  ManagedChromeSupervisor,
  type ChromeSupervisorDeps,
} from "../chrome-supervisor.js";
import type { ChromeManager } from "../chrome.js";

class MockChromeChild extends EventEmitter {
  killed = false;

  kill(_signal?: NodeJS.Signals): boolean {
    this.killed = true;
    return true;
  }
}

interface ScheduledTimer {
  id: number;
  callback: () => void;
  delayMs: number;
}

function createScheduler() {
  const timers = new Map<number, ScheduledTimer>();
  const delays: number[] = [];
  let nextId = 1;

  const setTimeoutImpl = ((callback: () => void, delayMs: number) => {
    const id = nextId++;
    timers.set(id, { id, callback, delayMs });
    delays.push(delayMs);
    return id as unknown as NodeJS.Timeout;
  }) as ChromeSupervisorDeps["setTimeout"];

  const clearTimeoutImpl = ((id: ReturnType<typeof setTimeout>) => {
    timers.delete(id as unknown as number);
  }) as ChromeSupervisorDeps["clearTimeout"];

  async function runNext(): Promise<void> {
    const next = [...timers.values()].sort((a, b) => a.delayMs - b.delayMs)[0];
    assert.ok(next, "expected a scheduled restart timer");
    timers.delete(next.id);
    next.callback();
    // Let the asynchronous launchOnce()/waitForCdp() chain settle.
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  }

  return {
    timers,
    delays,
    setTimeoutImpl,
    clearTimeoutImpl,
    runNext,
    pendingDelay: () => [...timers.values()][0]?.delayMs ?? null,
  };
}

function createManager() {
  const children: MockChromeChild[] = [];
  let launchCount = 0;
  const manager: ChromeManager = {
    ensureBinary: async () => "C:\\chrome\\chrome.exe",
    launch: () => {
      launchCount += 1;
      const child = new MockChromeChild();
      children.push(child);
      return child as unknown as ReturnType<ChromeManager["launch"]>;
    },
    waitForCdp: async () => undefined,
  };
  return {
    manager,
    children,
    get launchCount() {
      return launchCount;
    },
  };
}

function createSupervisor(overrides: Partial<ChromeSupervisorDeps> = {}) {
  const scheduler = createScheduler();
  const fixtures = createManager();
  let currentTime = 1_000;
  const supervisor = new ManagedChromeSupervisor({
    manager: fixtures.manager,
    host: "127.0.0.1",
    port: 9222,
    userDataDir: "C:\\Users\\test\\.bb-browser\\browser\\user-data",
    binaryPath: "C:\\chrome\\chrome.exe",
    initialBackoffMs: 10,
    maxBackoffMs: 30,
    cdpFailureThreshold: 3,
    stableResetMs: 30_000,
    now: () => currentTime,
    setTimeout: scheduler.setTimeoutImpl,
    clearTimeout: scheduler.clearTimeoutImpl,
    log: () => undefined,
    ...overrides,
  });
  return {
    supervisor,
    scheduler,
    fixtures,
    setNow: (time: number) => {
      currentTime = time;
    },
  };
}

describe("ManagedChromeSupervisor", () => {
  it("restarts a daemon-owned Chrome after its exit event", async () => {
    const { supervisor, scheduler, fixtures } = createSupervisor();

    await supervisor.start();
    assert.equal(fixtures.launchCount, 1);
    assert.equal(supervisor.status.state, "running");

    fixtures.children[0].emit("exit", 0, null);
    assert.equal(supervisor.status.state, "backoff");
    assert.equal(supervisor.status.restartAttempts, 1);
    assert.equal(scheduler.pendingDelay(), 10);

    await scheduler.runNext();
    assert.equal(fixtures.launchCount, 2);
    assert.equal(supervisor.status.state, "running");
  });

  it("uses exponential backoff capped at the configured maximum", async () => {
    const { supervisor, scheduler, fixtures } = createSupervisor();
    await supervisor.start();

    fixtures.children[0].emit("exit", 1, "SIGTERM");
    assert.equal(scheduler.pendingDelay(), 10);
    await scheduler.runNext();

    fixtures.children[1].emit("exit", 1, "SIGTERM");
    assert.equal(scheduler.pendingDelay(), 20);
    await scheduler.runNext();

    fixtures.children[2].emit("exit", 1, "SIGTERM");
    assert.equal(scheduler.pendingDelay(), 30);
    await scheduler.runNext();

    fixtures.children[3].emit("exit", 1, "SIGTERM");
    assert.equal(scheduler.pendingDelay(), 30);
  });

  it("resets backoff history after a stable connected period", async () => {
    const { supervisor, scheduler, fixtures, setNow } = createSupervisor();
    await supervisor.start();
    supervisor.noteCdpReady();

    fixtures.children[0].emit("exit", 1, "SIGTERM");
    assert.equal(supervisor.status.restartAttempts, 1);
    assert.equal(scheduler.pendingDelay(), 10);
    await scheduler.runNext();
    supervisor.noteCdpReady();

    setNow(32_000);
    fixtures.children[1].emit("exit", 1, "SIGTERM");
    assert.equal(supervisor.status.restartAttempts, 1);
    assert.equal(scheduler.pendingDelay(), 10);
  });

  it("converges a stale child ownership to detached when CDP recovers", async () => {
    const { supervisor, scheduler, fixtures } = createSupervisor();
    await supervisor.start();

    fixtures.children[0].emit("exit", 0, null);
    assert.equal(supervisor.status.ownership, "child");
    assert.equal(scheduler.timers.size, 1);

    supervisor.noteCdpReady();
    assert.equal(scheduler.timers.size, 0);
    assert.equal(supervisor.status.ownership, "detached");
    assert.equal(supervisor.status.state, "running");

    supervisor.noteCdpFailure(new Error("ECONNREFUSED"), true);
    supervisor.noteCdpFailure(new Error("ECONNREFUSED"), true);
    supervisor.noteCdpFailure(new Error("ECONNREFUSED"), true);
    assert.equal(scheduler.timers.size, 1);
    assert.equal(fixtures.children[0].killed, false);
  });

  it("does not schedule a restart after active daemon stop", async () => {
    const { supervisor, scheduler, fixtures } = createSupervisor();
    await supervisor.start();

    supervisor.stop();
    assert.equal(supervisor.status.state, "stopping");
    assert.equal(scheduler.timers.size, 0);

    fixtures.children[0].emit("exit", 0, null);
    assert.equal(supervisor.status.state, "stopped");
    assert.equal(scheduler.timers.size, 0);
    assert.equal(fixtures.launchCount, 1);

    supervisor.noteCdpFailure(new Error("ECONNREFUSED"), true);
    assert.equal(scheduler.timers.size, 0);
  });

  it("restarts after repeated CDP failures only after a live connection", async () => {
    const { supervisor, scheduler, fixtures } = createSupervisor();
    await supervisor.start();

    supervisor.noteCdpFailure(new Error("ECONNREFUSED"), true);
    supervisor.noteCdpFailure(new Error("ECONNREFUSED"), true);
    assert.equal(scheduler.timers.size, 0);

    supervisor.noteCdpFailure(new Error("ECONNREFUSED"), true);
    assert.equal(scheduler.timers.size, 1);
    assert.equal(fixtures.children[0].killed, true);
    assert.equal(supervisor.status.restartAttempts, 1);

    await scheduler.runNext();
    assert.equal(fixtures.launchCount, 2);
  });

  it("cancels a pending restart when CDP recovers before the backoff fires", async () => {
    const { supervisor, scheduler, fixtures } = createSupervisor();
    await supervisor.start();

    supervisor.noteCdpFailure(new Error("ECONNREFUSED"), true);
    supervisor.noteCdpFailure(new Error("ECONNREFUSED"), true);
    supervisor.noteCdpFailure(new Error("ECONNREFUSED"), true);
    assert.equal(scheduler.timers.size, 1);

    supervisor.noteCdpReady();
    assert.equal(scheduler.timers.size, 0);
    assert.equal(supervisor.status.state, "running");
    assert.equal(fixtures.launchCount, 1);
  });

  it("does not treat pre-connection boot failures as a lost browser", async () => {
    const { supervisor, scheduler } = createSupervisor();

    for (let i = 0; i < 10; i += 1) {
      supervisor.noteCdpFailure(new Error("ECONNREFUSED"), false);
    }

    assert.equal(scheduler.timers.size, 0);
    assert.equal(supervisor.status.restartAttempts, 0);
  });

  it("recovers a detached CLI-managed profile without killing the original child", async () => {
    const { supervisor, scheduler, fixtures } = createSupervisor({
      ownership: "detached",
    });
    supervisor.markDetached();
    assert.equal(supervisor.status.ownership, "detached");
    assert.equal(supervisor.status.state, "running");

    supervisor.noteCdpFailure(new Error("ECONNREFUSED"), true);
    supervisor.noteCdpFailure(new Error("ECONNREFUSED"), true);
    supervisor.noteCdpFailure(new Error("ECONNREFUSED"), true);

    assert.equal(scheduler.timers.size, 1);
    assert.equal(fixtures.children.length, 0);
    await scheduler.runNext();

    assert.equal(fixtures.launchCount, 1);
    assert.equal(supervisor.status.ownership, "child");
  });

  it("never recovers or kills an external browser", async () => {
    const { supervisor, scheduler } = createSupervisor({
      managed: false,
      ownership: "external",
    });

    for (let i = 0; i < 10; i += 1) {
      supervisor.noteCdpFailure(new Error("ECONNREFUSED"), true);
    }

    assert.equal(scheduler.timers.size, 0);
    assert.equal(supervisor.status.state, "external");
  });

  it("distinguishes never-connected and lost states with an executable command", () => {
    const { supervisor } = createSupervisor();

    const never = describeChromeUnavailable({
      everConnected: false,
      reconnecting: false,
      chrome: supervisor.status,
      host: "127.0.0.1",
      port: 9222,
    });
    assert.equal(never.connectionState, "never-connected");
    assert.equal(never.chromeState, "starting");
    assert.match(never.hint, /starting its dedicated Chrome/);
    assert.match(never.launchCommand ?? "", /--remote-debugging-port=9222/);
    assert.match(never.launchCommand ?? "", /--user-data-dir=.*user-data/);

    const externalNever = describeChromeUnavailable({
      everConnected: false,
      reconnecting: false,
      chrome: {
        ...supervisor.status,
        managed: false,
        ownership: "external",
        state: "external",
      },
      host: "127.0.0.1",
      port: 9222,
    });
    assert.equal(externalNever.connectionState, "never-connected");
    assert.match(externalNever.hint, /Chrome has not started/);

    const lost = describeChromeUnavailable({
      everConnected: true,
      reconnecting: true,
      chrome: {
        ...supervisor.status,
        state: "backoff",
        restartAttempts: 2,
      },
      host: "127.0.0.1",
      port: 9222,
    });
    assert.equal(lost.connectionState, "lost");
    assert.match(lost.hint, /automatically restarting/);
    assert.match(lost.hint, /restart 2/);
    assert.match(lost.launchCommand ?? "", /chrome\.exe/);

    const reconnectingLost = describeChromeUnavailable({
      everConnected: true,
      reconnecting: true,
      chrome: {
        ...supervisor.status,
        state: "running",
      },
      host: "127.0.0.1",
      port: 9222,
    });
    assert.match(reconnectingLost.hint, /keeps reconnecting/);
    assert.match(reconnectingLost.hint, /start the dedicated profile persistently/);
    assert.match(reconnectingLost.hint, /chrome\.exe/);

    const reconnectingNever = describeChromeUnavailable({
      everConnected: false,
      reconnecting: true,
      chrome: {
        ...supervisor.status,
        managed: false,
        ownership: "external",
        state: "external",
      },
      host: "127.0.0.1",
      port: 9222,
    });
    assert.equal(reconnectingNever.connectionState, "never-connected");
    assert.match(reconnectingNever.hint, /Chrome has not answered yet/);
    assert.match(reconnectingNever.hint, /run the dedicated profile persistently/);
    assert.match(reconnectingNever.hint, /chrome\.exe/);
  });

  it("builds a quoted cross-platform manual launch command", () => {
    const windows = buildChromeLaunchCommand({
      binaryPath: "C:\\Program Files\\Chrome\\chrome.exe",
      port: 9222,
      userDataDir: "C:\\Users\\Test User\\.bb-browser\\browser\\user-data",
      platform: "win32",
    });
    assert.match(windows, /^& "C:\\Program Files\\Chrome\\chrome\.exe"/);
    assert.match(windows, /--user-data-dir="C:\\Users\\Test User\\\.bb-browser\\browser\\user-data"/);

    const mac = buildChromeLaunchCommand({
      binaryPath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      port: 9222,
      userDataDir: "/Users/Test User/.bb-browser/browser/user-data",
      platform: "darwin",
    });
    assert.match(mac, /^'\/Applications\/Google Chrome\.app\/Contents\/MacOS\/Google Chrome'/);
    assert.match(mac, /--user-data-dir='\/Users\/Test User\/\.bb-browser\/browser\/user-data'/);
  });

  it("tracks downloading, launching, connecting, ready, and failed startup phases", async () => {
    let resolveBinary!: (value: string) => void;
    const { supervisor } = createSupervisor({
      manager: {
        ensureBinary: () => new Promise<string>((resolve) => { resolveBinary = resolve; }),
        launch: () => new MockChromeChild() as unknown as ReturnType<ChromeManager["launch"]>,
        waitForCdp: async () => undefined,
      },
    });

    const binaryPromise = supervisor.ensureBinary();
    assert.equal(supervisor.status.state, "downloading");
    assert.equal(supervisor.status.phase, "downloading");

    resolveBinary("/usr/bin/chrome");
    await binaryPromise;
    assert.equal(supervisor.status.state, "starting");
    assert.equal(supervisor.status.phase, "launching");

    await supervisor.start();
    assert.equal(supervisor.status.state, "running");
    assert.equal(supervisor.status.phase, "connecting");

    supervisor.noteCdpReady();
    assert.equal(supervisor.status.phase, "ready");
  });

  it("marks ensureBinary failures as failed with lastError", async () => {
    const { supervisor } = createSupervisor({
      manager: {
        ensureBinary: async () => {
          throw new Error("download failed: ETIMEDOUT");
        },
        launch: () => new MockChromeChild() as unknown as ReturnType<ChromeManager["launch"]>,
        waitForCdp: async () => undefined,
      },
    });

    await assert.rejects(() => supervisor.ensureBinary(), /ETIMEDOUT/);
    assert.equal(supervisor.status.state, "failed");
    assert.equal(supervisor.status.phase, "failed");
    assert.match(supervisor.status.lastError ?? "", /ETIMEDOUT/);
  });

  it("handles async child spawn error without crashing and marks fatal ENOENT as failed", async () => {
    const child = new MockChromeChild();
    const { supervisor, scheduler } = createSupervisor({
      manager: {
        ensureBinary: async () => "/missing/chrome",
        launch: () => child as unknown as ReturnType<ChromeManager["launch"]>,
        waitForCdp: () => new Promise<void>(() => {}),
      },
    });

    const startPromise = supervisor.start();
    const err = Object.assign(new Error("spawn /missing/chrome ENOENT"), { code: "ENOENT" });
    child.emit("error", err);

    const started = await startPromise;
    assert.equal(started, false);
    assert.equal(supervisor.status.state, "failed");
    assert.equal(supervisor.status.phase, "failed");
    assert.match(supervisor.status.lastError ?? "", /ENOENT/);
    assert.equal(scheduler.timers.size, 0, "fatal spawn error must not schedule a restart loop");
  });

  it("escalates SIGTERM to SIGKILL after killGraceMs when a hung Chrome child ignores SIGTERM", async () => {
    const signals: Array<NodeJS.Signals | undefined> = [];
    class HungChromeChild extends EventEmitter {
      killed = false;
      exitCode: number | null = null;
      signalCode: NodeJS.Signals | null = null;
      kill(signal?: NodeJS.Signals): boolean {
        this.killed = true;
        signals.push(signal);
        return true;
      }
    }

    const hungChild = new HungChromeChild();
    const killScheduler = createScheduler();
    const { supervisor } = createSupervisor({
      killGraceMs: 25,
      setKillTimeout: killScheduler.setTimeoutImpl,
      clearKillTimeout: killScheduler.clearTimeoutImpl,
      manager: {
        ensureBinary: async () => "/usr/bin/chrome",
        launch: () => hungChild as unknown as ReturnType<ChromeManager["launch"]>,
        waitForCdp: async () => undefined,
      },
    });

    await supervisor.start();
    supervisor.stop();
    assert.deepEqual(signals, ["SIGTERM"]);
    assert.equal(killScheduler.pendingDelay(), 25);

    await killScheduler.runNext();
    assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
  });

  it("cancels SIGKILL escalation when Chrome exits cleanly after SIGTERM", async () => {
    const signals: Array<NodeJS.Signals | undefined> = [];
    class PoliteChromeChild extends EventEmitter {
      killed = false;
      exitCode: number | null = null;
      signalCode: NodeJS.Signals | null = null;
      kill(signal?: NodeJS.Signals): boolean {
        this.killed = true;
        signals.push(signal);
        return true;
      }
    }

    const child = new PoliteChromeChild();
    const killScheduler = createScheduler();
    const { supervisor } = createSupervisor({
      killGraceMs: 25,
      setKillTimeout: killScheduler.setTimeoutImpl,
      clearKillTimeout: killScheduler.clearTimeoutImpl,
      manager: {
        ensureBinary: async () => "/usr/bin/chrome",
        launch: () => child as unknown as ReturnType<ChromeManager["launch"]>,
        waitForCdp: async () => undefined,
      },
    });

    await supervisor.start();
    supervisor.stop();
    assert.deepEqual(signals, ["SIGTERM"]);
    assert.equal(killScheduler.timers.size, 1);

    child.exitCode = 0;
    child.emit("exit", 0, "SIGTERM");
    assert.equal(killScheduler.timers.size, 0, "exit must cancel the pending SIGKILL timer");
    assert.deepEqual(signals, ["SIGTERM"]);
  });
});
