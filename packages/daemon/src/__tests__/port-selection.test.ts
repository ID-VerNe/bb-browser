/**
 * Port selection tests — the Windows `iphlpsvc` case from #217.
 *
 * Every test binds real sockets on 127.0.0.1 with ports derived from the pid so
 * parallel suites do not collide. No Chrome, no daemon process.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:net";
import { HttpServer } from "../http-server.js";
import type { CdpConnection } from "../cdp-connection.js";
import { isPortAvailable, isPortConflict, selectDaemonPort } from "../port-selection.js";

// A spread-out base keeps these ports away from the daemon (19824), the
// lifecycle tests (18100+) and below the Linux ephemeral range 32768–60999.
// The derived window stays inside its own 18200–18352 band, clear of the
// disconnect (18500+) and reconnect (18800+) suites.
const BASE = 18200 + (process.pid % 50) * 3;

function occupy(port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

function release(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

/** Fake CDP: `HttpServer.start` only wires the socket, never touches CDP. */
const stubCdp = {} as unknown as CdpConnection;

describe("port selection", () => {
  it("keeps the preferred port when it is free", async () => {
    const selection = await selectDaemonPort("127.0.0.1", BASE);
    assert.equal(selection.port, BASE);
    assert.equal(selection.fallback, false);
    assert.deepEqual(selection.skipped, []);
  });

  it("moves to the next port when the preferred one is taken", async () => {
    const held = await occupy(BASE);
    try {
      const selection = await selectDaemonPort("127.0.0.1", BASE);
      assert.equal(selection.port, BASE + 1);
      assert.equal(selection.fallback, true);
      assert.deepEqual(selection.skipped, [BASE]);
    } finally {
      await release(held);
    }
  });

  it("skips a run of occupied ports", async () => {
    const held = await Promise.all([occupy(BASE), occupy(BASE + 1), occupy(BASE + 2)]);
    try {
      const selection = await selectDaemonPort("127.0.0.1", BASE);
      assert.equal(selection.port, BASE + 3);
      assert.deepEqual(selection.skipped, [BASE, BASE + 1, BASE + 2]);
    } finally {
      await Promise.all(held.map(release));
    }
  });

  it("falls back to an OS-assigned port when the whole window is taken", async () => {
    const held = await Promise.all([occupy(BASE), occupy(BASE + 1), occupy(BASE + 2)]);
    try {
      const selection = await selectDaemonPort("127.0.0.1", BASE, { attempts: 3 });
      assert.equal(selection.port, 0, "port 0 asks the OS to assign one");
      assert.equal(selection.fallback, true);
      assert.equal(selection.skipped.length, 3);
    } finally {
      await Promise.all(held.map(release));
    }
  });

  it("falls back to an OS-assigned port past the top of the range", async () => {
    const held = await Promise.all([occupy(65534), occupy(65535)]);
    try {
      const selection = await selectDaemonPort("127.0.0.1", 65534, { attempts: 10 });
      assert.equal(selection.port, 0, "must not walk past 65535");
    } finally {
      await Promise.all(held.map(release));
    }
  });

  it("rejects an out-of-range preferred port instead of binding at random", async () => {
    await assert.rejects(selectDaemonPort("127.0.0.1", 70000), RangeError);
    await assert.rejects(selectDaemonPort("127.0.0.1", 0), RangeError);
    assert.equal(await isPortAvailable("127.0.0.1", 70000), false);
  });

  it("reports availability truthfully", async () => {
    const held = await occupy(BASE);
    try {
      assert.equal(await isPortAvailable("127.0.0.1", BASE), false);
      assert.equal(await isPortAvailable("127.0.0.1", BASE + 5), true);
    } finally {
      await release(held);
    }
  });

  it("classifies only real conflicts as port conflicts", () => {
    assert.equal(isPortConflict(Object.assign(new Error("x"), { code: "EADDRINUSE" })), true);
    assert.equal(isPortConflict(Object.assign(new Error("x"), { code: "EACCES" })), true);
    assert.equal(isPortConflict(Object.assign(new Error("x"), { code: "ECONNREFUSED" })), false);
    assert.equal(isPortConflict(undefined), false);
  });
});

describe("HttpServer port fallback", () => {
  it("starts on another port when the requested one is taken", async () => {
    const held = await occupy(BASE);
    const server = new HttpServer({ host: "127.0.0.1", port: BASE, cdp: stubCdp });
    try {
      await server.start();
      assert.notEqual(server.boundPort, BASE, "must not bind the occupied port");
      assert.equal(await isPortAvailable("127.0.0.1", server.boundPort), false, "new port is in use");
    } finally {
      await server.stop();
      await release(held);
    }
  });

  it("honours the requested port strictly when fallback is off", async () => {
    const held = await occupy(BASE);
    const server = new HttpServer({
      host: "127.0.0.1",
      port: BASE,
      cdp: stubCdp,
      portFallback: false,
    });
    try {
      await assert.rejects(server.start(), (error: NodeJS.ErrnoException) => error.code === "EADDRINUSE");
    } finally {
      await server.stop();
      await release(held);
    }
  });

  it("resolves an OS-assigned port to the real number", async () => {
    const server = new HttpServer({ host: "127.0.0.1", port: 0, cdp: stubCdp, portFallback: false });
    try {
      await server.start();
      assert.ok(server.boundPort > 0, "boundPort must report the actual port, not 0");
    } finally {
      await server.stop();
    }
  });
});
