/**
 * Port selection tests — the Windows `iphlpsvc` case from #217.
 *
 * Every test binds real sockets on 127.0.0.1 using OS-assigned ports, except for the explicit 65535 boundary test. No Chrome, no daemon process.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:net";
import { HttpServer } from "../http-server.js";
import type { CdpConnection } from "../cdp-connection.js";
import { isPortAvailable, isPortConflict, selectDaemonPort } from "../port-selection.js";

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

/** Reserve the occupied prefix and verify the next candidate is free before handing it back. */
async function reserve(occupied: number): Promise<{ base: number; held: Server[] }> {
  for (let attempt = 0; attempt < 32; attempt++) {
    const held = [await occupy(0)];
    const base = (held[0].address() as import("node:net").AddressInfo).port;
    try {
      if (base + occupied <= 65535) {
        for (let offset = 1; offset <= occupied; offset++) held.push(await occupy(base + offset));
        await release(held.pop()!);
        return { base, held };
      }
    } catch (error) {
      // Windows returns EACCES (not EADDRINUSE) for system-reserved ports next to an ephemeral one.
      if (!isPortConflict(error)) {
        await Promise.all(held.map(release));
        throw error;
      }
    }
    await Promise.all(held.map(release));
  }
  throw new Error("Could not reserve a consecutive loopback port window");
}

/** Fake CDP: `HttpServer.start` only wires the socket, never touches CDP. */
const stubCdp = {} as unknown as CdpConnection;

describe("port selection", () => {
  it("keeps the preferred port when it is free", async () => {
    const { base } = await reserve(0);
    const selection = await selectDaemonPort("127.0.0.1", base);
    assert.equal(selection.port, base);
    assert.equal(selection.fallback, false);
    assert.deepEqual(selection.skipped, []);
  });

  it("moves to the next port when the preferred one is taken", async () => {
    const { base, held } = await reserve(1);
    try {
      const selection = await selectDaemonPort("127.0.0.1", base);
      assert.equal(selection.port, base + 1);
      assert.equal(selection.fallback, true);
      assert.deepEqual(selection.skipped, [base]);
    } finally {
      await Promise.all(held.map(release));
    }
  });

  it("skips a run of occupied ports", async () => {
    const { base, held } = await reserve(3);
    try {
      const selection = await selectDaemonPort("127.0.0.1", base);
      assert.equal(selection.port, base + 3);
      assert.deepEqual(selection.skipped, [base, base + 1, base + 2]);
    } finally {
      await Promise.all(held.map(release));
    }
  });

  it("falls back to an OS-assigned port when the whole window is taken", async () => {
    const { base, held } = await reserve(3);
    try {
      const selection = await selectDaemonPort("127.0.0.1", base, { attempts: 3 });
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
    const { base, held } = await reserve(1);
    try {
      assert.equal(await isPortAvailable("127.0.0.1", base), false);
      assert.equal(await isPortAvailable("127.0.0.1", base + 1), true);
    } finally {
      await Promise.all(held.map(release));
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
    const { base, held } = await reserve(1);
    const server = new HttpServer({ host: "127.0.0.1", port: base, cdp: stubCdp });
    try {
      await server.start();
      assert.notEqual(server.boundPort, base, "must not bind the occupied port");
      assert.equal(await isPortAvailable("127.0.0.1", server.boundPort), false, "new port is in use");
    } finally {
      await server.stop();
      await Promise.all(held.map(release));
    }
  });

  it("honours the requested port strictly when fallback is off", async () => {
    const { base, held } = await reserve(1);
    const server = new HttpServer({
      host: "127.0.0.1",
      port: base,
      cdp: stubCdp,
      portFallback: false,
    });
    try {
      await assert.rejects(server.start(), (error: NodeJS.ErrnoException) => error.code === "EADDRINUSE");
    } finally {
      await server.stop();
      await Promise.all(held.map(release));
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
