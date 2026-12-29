import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import {
  buildChromeLaunchCommand,
  describeChromeUnavailable,
  ManagedChromeSupervisor,
  type ChromeSupervisorDeps,
} from "../chrome-supervisor.js";
import { createChromeManager, type ChromeManager } from "../chrome.js";

class MockChromeChild extends EventEmitter {
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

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
    childExitGraceMs: 10,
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
  it("stays stopped after a daemon-owned Chrome exits cleanly (window closed)", async () => {
    const { supervisor, scheduler, fixtures } = createSupervisor();

    await supervisor.start();
    assert.equal(fixtures.launchCount, 1);
    assert.equal(supervisor.status.state, "running");

    fixtures.children[0].emit("exit", 0, null);
    assert.equal(supervisor.status.state, "stopped");
    assert.equal(supervisor.status.restartAttempts, 0);
    assert.equal(supervisor.status.nextAttemptAt, null);
    assert.equal(supervisor.status.lastExit?.code, 0);
    assert.equal(scheduler.timers.size, 0);
    assert.equal(fixtures.launchCount, 1);
  });

  it("does not reopen after a late clean exit during restart backoff", async () => {
    const { supervisor, scheduler, fixtures } = createSupervisor();
    await supervisor.start();

    supervisor.noteCdpFailure(new Error("ECONNREFUSED"), true);
    supervisor.noteCdpFailure(new Error("ECONNREFUSED"), true);
    supervisor.noteCdpFailure(new Error("ECONNREFUSED"), true);
    await scheduler.runNext(); // exit grace expires and restart is scheduled

    assert.equal(fixtures.children[0].killed, true);
    assert.equal(supervisor.status.state, "backoff");
    assert.equal(supervisor.status.restartAttempts, 1);
    assert.equal(scheduler.timers.size, 1);

    // The terminated process finally reports a clean exit before the restart
    // timer fires. The intentional-close path must cancel that timer.
    fixtures.children[0].emit("exit", 0, null);

    assert.equal(supervisor.status.state, "stopped");
    assert.equal(supervisor.status.restartAttempts, 0);
    assert.equal(supervisor.status.consecutiveCdpFailures, 0);
    assert.equal(supervisor.status.nextAttemptAt, null);
    assert.equal(scheduler.timers.size, 0);
    assert.equal(fixtures.launchCount, 1);
  });

  it("waits for a slow natural exit before killing an unreachable child", async () => {
    const { supervisor, scheduler, fixtures } = createSupervisor();
    await supervisor.start();

    supervisor.noteCdpFailure(new Error("ECONNREFUSED"), true);
    supervisor.noteCdpFailure(new Error("ECONNREFUSED"), true);
    supervisor.noteCdpFailure(new Error("ECONNREFUSED"), true);

    assert.equal(fixtures.children[0].killed, false);
    assert.equal(supervisor.status.state, "backoff");
    assert.equal(scheduler.timers.size, 1);

    // The user's window-close sequence reaches the natural exit event inside
    // the short grace period.
    fixtures.children[0].emit("exit", 0, null);

    assert.equal(fixtures.children[0].killed, false);
    assert.equal(supervisor.status.state, "stopped");
    assert.equal(scheduler.timers.size, 0);
    assert.equal(fixtures.launchCount, 1);
  });

  it("resets restart history when a child exits cleanly after earlier crashes", async () => {
    const { supervisor, scheduler, fixtures } = createSupervisor();
    await supervisor.start();

    fixtures.children[0].emit("exit", 1, null);
    assert.equal(supervisor.status.restartAttempts, 1);
    await scheduler.runNext();
    assert.equal(fixtures.launchCount, 2);
    assert.equal(supervisor.status.state, "running");

    fixtures.children[1].emit("exit", 0, null);

    assert.equal(supervisor.status.state, "stopped");
    assert.equal(supervisor.status.restartAttempts, 0);
    assert.equal(supervisor.status.consecutiveCdpFailures, 0);
    assert.equal(scheduler.timers.size, 0);
  });

  it("restarts a daemon-owned Chrome after an unclean exit (crash)", async () => {
    const { supervisor, scheduler, fixtures } = createSupervisor();

    await supervisor.start();
    assert.equal(fixtures.launchCount, 1);
    assert.equal(supervisor.status.state, "running");

    fixtures.children[0].emit("exit", 1, null);
    assert.equal(supervisor.status.state, "backoff");
    assert.equal(supervisor.status.restartAttempts, 1);
    assert.equal(scheduler.pendingDelay(), 10);

    await scheduler.runNext();
    assert.equal(fixtures.launchCount, 2);
    assert.equal(supervisor.status.state, "running");
  });

  it("restarts a daemon-owned Chrome after a signal exit", async () => {
    const { supervisor, scheduler, fixtures } = createSupervisor();

    await supervisor.start();
    fixtures.children[0].emit("exit", null, "SIGKILL");
    assert.equal(supervisor.status.state, "backoff");
    assert.equal(supervisor.status.lastExit?.signal, "SIGKILL");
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

  it("revives a stopped supervisor to detached when a new CDP connection becomes ready", async () => {
    const { supervisor, scheduler, fixtures } = createSupervisor();
    await supervisor.start();

    // User closes the dedicated window: clean exit, no restart scheduled.
    fixtures.children[0].emit("exit", 0, null);
    assert.equal(supervisor.status.state, "stopped");
    assert.equal(supervisor.status.ownership, "child");
    assert.equal(scheduler.timers.size, 0);

    // The next bb-browser command launches a fresh window; the daemon connects
    // to it and must treat the process as detached instead of a stale child.
    supervisor.noteCdpReady();
    assert.equal(scheduler.timers.size, 0);
    assert.equal(supervisor.status.ownership, "detached");
    assert.equal(supervisor.status.state, "running");
    assert.equal(fixtures.launchCount, 1);

    // That detached browser going away again is not auto-restarted either.
    supervisor.noteCdpFailure(new Error("ECONNREFUSED"), true);
    supervisor.noteCdpFailure(new Error("ECONNREFUSED"), true);
    assert.equal(supervisor.status.state, "running");
    supervisor.noteCdpFailure(new Error("ECONNREFUSED"), true);
    assert.equal(supervisor.status.state, "stopped");
    assert.equal(scheduler.timers.size, 0);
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

    // A late CDP connection event during shutdown must not revive the supervisor.
    supervisor.noteCdpReady();
    assert.equal(supervisor.status.state, "stopped");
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
    assert.equal(fixtures.children[0].killed, false);
    assert.equal(supervisor.status.restartAttempts, 0);

    // The short natural-exit grace expires before the child is killed.
    await scheduler.runNext();
    assert.equal(fixtures.children[0].killed, true);
    assert.equal(supervisor.status.restartAttempts, 1);
    assert.equal(scheduler.timers.size, 1);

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
    assert.equal(fixtures.children[0].killed, false);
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

  it("stops a detached CLI-managed profile after repeated CDP failures without killing or relaunching", async () => {
    const { supervisor, scheduler, fixtures } = createSupervisor({
      ownership: "detached",
    });
    supervisor.markDetached();
    assert.equal(supervisor.status.ownership, "detached");
    assert.equal(supervisor.status.state, "running");

    supervisor.noteCdpFailure(new Error("ECONNREFUSED"), true);
    supervisor.noteCdpFailure(new Error("ECONNREFUSED"), true);
    assert.equal(supervisor.status.state, "running");
    assert.equal(scheduler.timers.size, 0);

    supervisor.noteCdpFailure(new Error("ECONNREFUSED"), true);
    assert.equal(supervisor.status.state, "stopped");
    assert.equal(supervisor.status.nextAttemptAt, null);
    assert.match(supervisor.status.lastError ?? "", /ECONNREFUSED/);
    assert.equal(scheduler.timers.size, 0);
    assert.equal(fixtures.children.length, 0);
    assert.equal(fixtures.launchCount, 0);

    // More failures while stopped must not schedule anything.
    supervisor.noteCdpFailure(new Error("ECONNREFUSED"), true);
    assert.equal(scheduler.timers.size, 0);

    // The next bb-browser command launches a new detached window and the
    // daemon connects to it: the supervisor returns to running.
    supervisor.noteCdpReady();
    assert.equal(supervisor.status.state, "running");
    assert.equal(supervisor.status.ownership, "detached");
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

    const closed = describeChromeUnavailable({
      everConnected: true,
      reconnecting: true,
      chrome: {
        ...supervisor.status,
        ownership: "child",
        state: "stopped",
        lastExit: { code: 0, signal: null, at: "2026-01-01T00:00:00.000Z" },
      },
      host: "127.0.0.1",
      port: 9222,
    });
    assert.equal(closed.connectionState, "lost");
    assert.equal(closed.chromeState, "stopped");
    assert.match(closed.hint, /window was closed; the daemon will not reopen it automatically/);
    assert.match(closed.hint, /bb-browser open about:blank/);
    assert.match(closed.hint, /To start it manually/);
    assert.match(closed.launchCommand ?? "", /chrome\.exe/);

    const unreachableDetached = describeChromeUnavailable({
      everConnected: true,
      reconnecting: false,
      chrome: {
        ...supervisor.status,
        ownership: "detached",
        state: "stopped",
        lastExit: null,
      },
      host: "127.0.0.1",
      port: 9222,
    });
    assert.equal(unreachableDetached.chromeState, "stopped");
    assert.match(
      unreachableDetached.hint,
      /profile is closed or no longer reachable; the daemon will not reopen it automatically/,
    );
    assert.doesNotMatch(unreachableDetached.hint, /window was closed/);
    assert.match(unreachableDetached.hint, /bb-browser open about:blank/);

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

  it("transitions to failed without crashing on async ENOENT spawn error", async () => {
    const signals: AbortSignal[] = [];
    const fixtures = createManager();
    fixtures.manager.waitForCdp = (_host, _port, _timeoutMs, signal) =>
      new Promise<void>((_resolve, reject) => {
        if (signal) {
          signals.push(signal);
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }
      });

    const { supervisor, scheduler } = createSupervisor({ manager: fixtures.manager });
    const startPromise = supervisor.start();

    assert.equal(fixtures.children.length, 1);
    assert.equal(signals.length, 1);
    assert.equal(signals[0].aborted, false);

    const enoent = Object.assign(new Error("spawn /missing/chrome ENOENT"), { code: "ENOENT" });
    assert.doesNotThrow(() => {
      fixtures.children[0].emit("error", enoent);
    });

    const started = await startPromise;
    assert.equal(started, false);
    assert.equal(signals[0].aborted, true);
    assert.equal(supervisor.status.state, "failed");
    assert.match(supervisor.status.lastError ?? "", /ENOENT/);
    assert.equal(supervisor.status.restartAttempts, 0);
    assert.equal(scheduler.timers.size, 0);
  });

  it("transitions to failed on async EACCES error and retries non-fatal async errors", async () => {
    const fixtures = createManager();
    fixtures.manager.waitForCdp = (_host, _port, _timeoutMs, signal) =>
      new Promise<void>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });

    const { supervisor: eaccesSup, scheduler: eaccesScheduler } = createSupervisor({
      manager: fixtures.manager,
    });
    const eaccesStart = eaccesSup.start();
    const eacces = Object.assign(new Error("spawn /no-exec/chrome EACCES"), { code: "EACCES" });
    fixtures.children[0].emit("error", eacces);
    assert.equal(await eaccesStart, false);
    assert.equal(eaccesSup.status.state, "failed");
    assert.equal(eaccesScheduler.timers.size, 0);

    const transientFixtures = createManager();
    transientFixtures.manager.waitForCdp = (_host, _port, _timeoutMs, signal) =>
      new Promise<void>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    const { supervisor: transientSup, scheduler: transientScheduler } = createSupervisor({
      manager: transientFixtures.manager,
    });
    const transientStart = transientSup.start();
    const eagain = Object.assign(new Error("spawn chrome EAGAIN"), { code: "EAGAIN" });
    transientFixtures.children[0].emit("error", eagain);
    assert.equal(await transientStart, false);
    assert.equal(transientSup.status.state, "backoff");
    assert.equal(transientSup.status.restartAttempts, 1);
    assert.equal(transientScheduler.timers.size, 1);
  });

  it("aborts waitForCdp and schedules only one restart on early child exit", async () => {
    const signals: AbortSignal[] = [];
    const fixtures = createManager();
    const rejectors: Array<(err: Error) => void> = [];
    fixtures.manager.waitForCdp = (_host, _port, _timeoutMs, signal) =>
      new Promise<void>((_resolve, reject) => {
        rejectors.push(reject);
        if (signal) {
          signals.push(signal);
          signal.addEventListener("abort", () => reject(new Error("CDP wait aborted")), {
            once: true,
          });
        }
      });

    const { supervisor, scheduler } = createSupervisor({ manager: fixtures.manager });
    const startPromise = supervisor.start();

    assert.equal(fixtures.children.length, 1);
    assert.equal(signals.length, 1);
    assert.equal(signals[0].aborted, false);

    fixtures.children[0].emit("exit", 1, null);
    assert.equal(signals[0].aborted, true);
    assert.equal(supervisor.status.state, "backoff");
    assert.equal(supervisor.status.restartAttempts, 1);
    assert.equal(scheduler.timers.size, 1);

    // Ensure the rejected waitForCdp catch path does not schedule a second restart
    // or clobber state.
    rejectors[0]?.(new Error("late rejection"));
    const started = await startPromise;
    assert.equal(started, false);
    assert.equal(supervisor.status.state, "backoff");
    assert.equal(supervisor.status.restartAttempts, 1);
    assert.equal(scheduler.timers.size, 1);
  });

  it("ignores late exit events from a previously terminated child", async () => {
    const { supervisor, scheduler, fixtures } = createSupervisor();
    await supervisor.start();
    assert.equal(fixtures.launchCount, 1);

    // Trigger CDP failure recovery: child 0 is terminated, restart timer is scheduled,
    // and child 1 launches before child 0 emits its late exit event.
    supervisor.noteCdpFailure(new Error("ECONNREFUSED"), true);
    supervisor.noteCdpFailure(new Error("ECONNREFUSED"), true);
    supervisor.noteCdpFailure(new Error("ECONNREFUSED"), true);
    assert.equal(fixtures.children[0].killed, false);
    assert.equal(scheduler.timers.size, 1);

    await scheduler.runNext();
    assert.equal(fixtures.children[0].killed, true);
    assert.equal(scheduler.timers.size, 1);

    await scheduler.runNext();
    assert.equal(fixtures.launchCount, 2);
    assert.equal(supervisor.status.state, "running");
    assert.equal(scheduler.timers.size, 0);

    // Late exit from superseded child 0 must not clear live child 1 or schedule a restart.
    fixtures.children[0].emit("exit", null, "SIGTERM");
    assert.equal(supervisor.status.state, "running");
    assert.equal(supervisor.status.lastExit, null);
    assert.equal(scheduler.timers.size, 0);
    assert.equal(fixtures.launchCount, 2);

    // Live child 1 must still be tracked and restart normally if it later
    // crashes (non-zero exit). A clean exit from the live child would instead
    // be treated as an intentional close.
    fixtures.children[1].emit("exit", 1, null);
    const afterLiveExit = supervisor.status;
    assert.equal(afterLiveExit.state, "backoff");
    assert.equal(afterLiveExit.lastExit?.code, 1);
    assert.equal(scheduler.timers.size, 1);
  });

  it("ignores a late clean exit from a superseded child after the replacement is running", async () => {
    const { supervisor, scheduler, fixtures } = createSupervisor();
    await supervisor.start();

    supervisor.noteCdpFailure(new Error("ECONNREFUSED"), true);
    supervisor.noteCdpFailure(new Error("ECONNREFUSED"), true);
    supervisor.noteCdpFailure(new Error("ECONNREFUSED"), true);
    await scheduler.runNext(); // natural-exit grace expires
    await scheduler.runNext(); // restart backoff fires
    assert.equal(fixtures.launchCount, 2);
    assert.equal(supervisor.status.state, "running");

    // The old child finally reporting a clean exit must not stop the new one.
    fixtures.children[0].emit("exit", 0, null);
    assert.equal(supervisor.status.state, "running");
    assert.equal(supervisor.status.lastExit, null);
    assert.equal(scheduler.timers.size, 0);
    assert.equal(fixtures.launchCount, 2);
  });

  it("aborts waitForCdp when stop() is called during startup", async () => {
    const signals: AbortSignal[] = [];
    const fixtures = createManager();
    fixtures.manager.waitForCdp = (_host, _port, _timeoutMs, signal) =>
      new Promise<void>((_resolve, reject) => {
        if (signal) {
          signals.push(signal);
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }
      });

    const { supervisor, scheduler } = createSupervisor({ manager: fixtures.manager });
    const startPromise = supervisor.start();

    assert.equal(signals.length, 1);
    assert.equal(signals[0].aborted, false);

    supervisor.stop();
    assert.equal(signals[0].aborted, true);
    assert.equal(await startPromise, false);
    assert.equal(scheduler.timers.size, 0);
    assert.equal(supervisor.status.state, "stopping");
  });

  it("cancels ChromeManager.waitForCdp promptly when AbortSignal aborts", async () => {
    const manager = createChromeManager({ findSystemChrome: () => null });
    const controller = new AbortController();
    const startedAt = Date.now();

    const waitPromise = manager.waitForCdp("127.0.0.1", 1, 10_000, controller.signal);
    setTimeout(() => controller.abort("child-exit"), 20);

    await assert.rejects(waitPromise, /child-exit|CDP wait aborted/);
    assert.ok(Date.now() - startedAt < 2_000, "waitForCdp should abort promptly without waiting for timeoutMs");
  });
});
