/**
 * Regression tests for POST /command request body handling (#154).
 *
 * Covers the body size cap (header precheck + streaming accumulation) and
 * JSON validation so malformed or non-object bodies get a clean 400 instead of
 * leaking TypeErrors or dispatching with `undefined`.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { request, type IncomingMessage } from "node:http";
import { HttpServer, MAX_COMMAND_BODY_BYTES } from "../http-server.js";
import type { CdpConnection } from "../cdp-connection.js";

interface HttpResult {
  status: number;
  body: any;
  raw: string;
  headers: Record<string, string | string[] | undefined>;
}

/**
 * Stub CDP that is permanently unavailable. A request that passes body
 * validation reaches the CDP readiness wait and gets the existing 503, which
 * lets these tests exercise the full HTTP path without spawning Chrome.
 */
function unavailableCdp(): CdpConnection {
  return {
    connected: false,
    waitForCommandWindow: async () => {
      throw new Error("CDP unavailable");
    },
    describeUnavailable: () => ({ context: "127.0.0.1:9222", hint: "Start Chrome" }),
    tabManager: {
      allTabs: () => [],
      currentSeq: () => 0,
    },
    everConnected: false,
    reconnecting: false,
    reconnectAttempts: 0,
    lastError: null,
    currentTargetId: undefined,
  } as unknown as CdpConnection;
}

async function withServer(
  cdp: CdpConnection,
  fn: (port: number) => Promise<void>,
): Promise<void> {
  const server = new HttpServer({ host: "127.0.0.1", port: 0, cdp, portFallback: false });
  await server.start();
  const port = server.boundPort;
  try {
    await fn(port);
  } finally {
    await server.stop();
  }
}

function readResponse(res: IncomingMessage): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    res.on("data", (chunk: Buffer) => chunks.push(chunk));
    res.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf-8");
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        body = undefined;
      }
      resolve({ status: res.statusCode ?? 0, body, raw, headers: res.headers });
    });
    res.on("error", reject);
  });
}

function requestRaw(port: number, method: string, path: string): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port, method, path },
      (res) => {
        readResponse(res).then(resolve, reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function postRaw(port: number, payload: string): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(payload, "utf-8");
    const req = request(
      {
        host: "127.0.0.1",
        port,
        method: "POST",
        path: "/command",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(body.length),
        },
      },
      (res) => {
        readResponse(res).then(resolve, reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

function getStatus(port: number): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port, method: "GET", path: "/status" },
      (res) => {
        readResponse(res).then(resolve, reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/**
 * Sends a real oversized body with Content-Length, exercising the header
 * precheck path. The body is fully sent (4 MiB) so a regression that closes
 * the socket before draining shows up as ECONNRESET instead of 413.
 */
function postDeclaredOversized(port: number): Promise<HttpResult> {
  const body = Buffer.alloc(4 * 1024 * 1024, 0x78);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        method: "POST",
        path: "/command",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(body.length),
        },
      },
      (res) => {
        readResponse(res).then(resolve, reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

/**
 * Streams 4 MiB with chunked transfer encoding (no Content-Length), bypassing
 * the header precheck so the streaming accumulation limit must stop buffering
 * while still draining enough to deliver the 413.
 */
function postChunkedOversized(port: number): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        method: "POST",
        path: "/command",
        headers: { "Content-Type": "application/json" },
      },
      (res) => {
        readResponse(res).then(resolve, reject);
      },
    );
    req.on("error", reject);

    const chunk = Buffer.alloc(64 * 1024, 0x20);
    const count = 64; // 4 MiB
    for (let i = 0; i < count; i++) req.write(chunk);
    req.end();
  });
}

/** A perfectly JSON-valid body padded to exactly `length` bytes. */
function paddedObjectBody(length: number): string {
  const prefix = '{"method":"tab_list","pad":"';
  const suffix = '"}';
  const padLength = length - prefix.length - suffix.length;
  assert.ok(padLength >= 0);
  return `${prefix}${"a".repeat(padLength)}${suffix}`;
}

const EXPECTED_LIMIT_MESSAGE = `Request body too large (limit ${MAX_COMMAND_BODY_BYTES} bytes)`;

describe("POST /command body validation", () => {
  it("rejects a null body with 400 instead of leaking a TypeError", async () => {
    await withServer(unavailableCdp(), async (port) => {
      const res = await postRaw(port, "null");
      assert.equal(res.status, 400);
      assert.equal(res.body?.error?.message, "Request body must be a JSON object");
      assert.doesNotMatch(res.body.error.message, /Cannot read properties of null/);
    });
  });

  it("rejects arrays, numbers, strings and booleans as non-object JSON", async () => {
    await withServer(unavailableCdp(), async (port) => {
      for (const payload of ["[]", "[1,2]", "123", '"str"', "true", "false"]) {
        const res = await postRaw(port, payload);
        assert.equal(res.status, 400, `payload ${payload}`);
        assert.equal(
          res.body?.error?.message,
          "Request body must be a JSON object",
          `payload ${payload}`,
        );
      }
    });
  });

  it("rejects malformed JSON with 400 Invalid JSON", async () => {
    await withServer(unavailableCdp(), async (port) => {
      for (const payload of ["{bad json", '{"method":', ""]) {
        const res = await postRaw(port, payload);
        assert.equal(res.status, 400, `payload ${JSON.stringify(payload)}`);
        assert.equal(res.body?.error?.message, "Invalid JSON");
      }
    });
  });

  it("rejects invalid eval timeoutMs with 400 before waiting for CDP (#183)", async () => {
    await withServer(unavailableCdp(), async (port) => {
      for (const timeoutMs of [-1, 1.5, "500"]) {
        const res = await postRaw(port, JSON.stringify({ method: "eval", script: "1", timeoutMs }));
        assert.equal(res.status, 400, `timeoutMs=${JSON.stringify(timeoutMs)}`);
        assert.match(res.body?.error?.message ?? "", /--timeout must be a safe integer/);
      }
    });
  });

  it("lets a valid JSON object through validation to the CDP readiness check", async () => {
    await withServer(unavailableCdp(), async (port) => {
      const res = await postRaw(port, JSON.stringify({ method: "tab_list" }));
      assert.notEqual(res.status, 400);
      assert.notEqual(res.status, 413);
      assert.equal(res.status, 503);
      assert.match(res.body?.error?.message, /Chrome not connected/);
    });
  });
});

describe("POST /command body size limit", () => {
  it("rejects a real 4 MiB Content-Length body with 413 (no ECONNRESET) and keeps serving", async () => {
    await withServer(unavailableCdp(), async (port) => {
      const res = await postDeclaredOversized(port);
      assert.equal(res.status, 413);
      assert.equal(res.body?.error?.message, EXPECTED_LIMIT_MESSAGE);

      const status = await getStatus(port);
      assert.equal(status.status, 200, "server must stay alive after rejecting a large body");
    });
  });

  it("rejects a real 4 MiB chunked body exceeding the limit without Content-Length", async () => {
    await withServer(unavailableCdp(), async (port) => {
      const res = await postChunkedOversized(port);
      assert.equal(res.status, 413);
      assert.equal(res.body?.error?.message, EXPECTED_LIMIT_MESSAGE);

      const status = await getStatus(port);
      assert.equal(status.status, 200, "server must stay alive after rejecting a chunked large body");
    });
  });

  it("accepts a body exactly at the limit and rejects limit+1", async () => {
    await withServer(unavailableCdp(), async (port) => {
      const atLimit = paddedObjectBody(MAX_COMMAND_BODY_BYTES);
      assert.equal(Buffer.byteLength(atLimit), MAX_COMMAND_BODY_BYTES);
      const okRes = await postRaw(port, atLimit);
      assert.equal(okRes.status, 503, "exactly-at-limit body passes size/JSON checks");

      const oneOver = paddedObjectBody(MAX_COMMAND_BODY_BYTES + 1);
      const overRes = await postRaw(port, oneOver);
      assert.equal(overRes.status, 413);
      assert.equal(overRes.body?.error?.message, EXPECTED_LIMIT_MESSAGE);
    });
  });
});

describe("/status route matching (#160)", () => {
  it("matches /status with a query string and a trailing slash", async () => {
    await withServer(unavailableCdp(), async (port) => {
      for (const path of ["/status?x=1", "/status/", "/status?tab=abc"]) {
        const res = await requestRaw(port, "GET", path);
        assert.equal(res.status, 200, `path ${path}`);
        assert.equal(res.body?.running, true);
      }
    });
  });

  it("answers HEAD /status with 200, JSON headers, and no body", async () => {
    await withServer(unavailableCdp(), async (port) => {
      const res = await requestRaw(port, "HEAD", "/status");
      assert.equal(res.status, 200);
      assert.equal(res.raw, "");
      assert.match(String(res.headers["content-type"] ?? ""), /application\/json/);
      // HEAD reports the GET body's Content-Length, but sends no body.
      assert.notEqual(String(res.headers["content-length"]), "0");
    });
  });

  it("still 404s unknown paths", async () => {
    await withServer(unavailableCdp(), async (port) => {
      const res = await requestRaw(port, "GET", "/unknown?x=1");
      assert.equal(res.status, 404);
    });
  });
});
