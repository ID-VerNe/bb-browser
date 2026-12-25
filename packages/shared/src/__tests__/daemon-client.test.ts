import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { DaemonHttpError, httpJson, isProcessAlive } from "../daemon-client.js";

const originalKill = process.kill;
let killCalls: Array<{ pid: number; signal?: NodeJS.Signals | number }>;
let nextError: NodeJS.ErrnoException | null;

function makeErrnoException(code: string): NodeJS.ErrnoException {
  const error = new Error(code) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

beforeEach(() => {
  killCalls = [];
  nextError = null;
  process.kill = ((pid: number, signal?: NodeJS.Signals | number) => {
    killCalls.push({ pid, signal });
    if (nextError) throw nextError;
  }) as unknown as typeof process.kill;
});

afterEach(() => {
  process.kill = originalKill;
});

describe("isProcessAlive", () => {
  it("treats EPERM as alive because the process exists but cannot be signaled", () => {
    nextError = makeErrnoException("EPERM");

    assert.equal(isProcessAlive(41980), true);
    assert.deepEqual(killCalls, [{ pid: 41980, signal: 0 }]);
  });

  it("treats ESRCH as dead", () => {
    nextError = makeErrnoException("ESRCH");

    assert.equal(isProcessAlive(41980), false);
    assert.deepEqual(killCalls, [{ pid: 41980, signal: 0 }]);
  });

  it("conservatively treats other signal errors as alive", () => {
    nextError = makeErrnoException("EACCES");

    assert.equal(isProcessAlive(41980), true);
  });

  for (const pid of [0, -1, 1.5, Number.NaN]) {
    it(`rejects invalid pid ${String(pid)} without signaling`, () => {
      assert.equal(isProcessAlive(pid), false);
      assert.deepEqual(killCalls, []);
    });
  }

  it("returns true when signal 0 succeeds", () => {
    assert.equal(isProcessAlive(41980), true);
  });
});

describe("httpJson typed DaemonHttpError", () => {
  async function withMockServer(
    handler: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void,
    run: (port: number) => Promise<void>,
  ) {
    const server = createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      await run(port);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it("parses structured HTTP 503 recovery JSON into DaemonHttpError", async () => {
    const body = JSON.stringify({
      error: {
        message: "Chrome not connected (CDP at 127.0.0.1:9222)\nManaged Chrome exited; daemon is restarting it.",
        hint: "Managed Chrome exited; daemon is restarting it.",
        connectionState: "lost",
        chromeState: "backoff",
        launchCommand: 'chrome --remote-debugging-port=9222',
      },
    });

    await withMockServer(
      (_req, res) => {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(body);
      },
      async (port) => {
        await assert.rejects(
          () => httpJson("POST", "/command", { host: "127.0.0.1", port, token: "tok" }, { method: "snap" }),
          (err: unknown) => {
            assert.ok(err instanceof DaemonHttpError);
            assert.equal(err.statusCode, 503);
            assert.match(err.message, /Chrome not connected/);
            assert.equal(err.hint, "Managed Chrome exited; daemon is restarting it.");
            assert.equal(err.connectionState, "lost");
            assert.equal(err.chromeState, "backoff");
            assert.equal(err.launchCommand, "chrome --remote-debugging-port=9222");
            assert.equal(err.rawBody, body);
            return true;
          },
        );
      },
    );
  });

  it("parses HTTP 400 JSON error body into DaemonHttpError", async () => {
    const body = JSON.stringify({ error: { message: "Invalid JSON" } });

    await withMockServer(
      (_req, res) => {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(body);
      },
      async (port) => {
        await assert.rejects(
          () => httpJson("POST", "/command", { host: "127.0.0.1", port, token: "tok" }, {}),
          (err: unknown) => {
            assert.ok(err instanceof DaemonHttpError);
            assert.equal(err.statusCode, 400);
            assert.equal(err.message, "Invalid JSON");
            assert.equal(err.hint, undefined);
            assert.equal(err.rawBody, body);
            return true;
          },
        );
      },
    );
  });

  it("falls back to raw body text when daemon returns non-JSON 5xx content", async () => {
    await withMockServer(
      (_req, res) => {
        res.writeHead(502, { "Content-Type": "text/plain" });
        res.end("Bad Gateway from proxy");
      },
      async (port) => {
        await assert.rejects(
          () => httpJson("GET", "/status", { host: "127.0.0.1", port, token: "tok" }),
          (err: unknown) => {
            assert.ok(err instanceof DaemonHttpError);
            assert.equal(err.statusCode, 502);
            assert.equal(err.message, "Bad Gateway from proxy");
            assert.equal(err.rawBody, "Bad Gateway from proxy");
            return true;
          },
        );
      },
    );
  });
});
