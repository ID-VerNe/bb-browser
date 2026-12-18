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
      resolve({ status: res.statusCode ?? 0, body, raw });
    });
    res.on("error", reject);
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
 * Sends headers declaring an oversized Content-Length but no body, so the
 * rejection must come from the header precheck before any body is read.
 */
function postDeclaredOversized(port: number, declaredLength: number): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        method: "POST",
        path: "/command",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(declaredLength),
        },
      },
      (res) => {
        readResponse(res).then((result) => {
          req.destroy();
          resolve(result);
        }, reject);
      },
    );
    req.on("error", reject);
    req.flushHeaders();
  });
}

/**
 * Streams more than the cap with chunked transfer encoding (no Content-Length),
 * bypassing the header precheck so the streaming accumulation limit must stop
 * it. Any client-side reset after the response is delivered is ignored.
 */
function postChunkedOversized(port: number): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    let gotResponse = false;
    const req = request(
      {
        host: "127.0.0.1",
        port,
        method: "POST",
        path: "/command",
        headers: { "Content-Type": "application/json" },
      },
      (res) => {
        gotResponse = true;
        readResponse(res).then((result) => {
          req.destroy();
          resolve(result);
        }, reject);
      },
    );
    req.on("error", (error) => {
      if (!gotResponse) reject(error);
    });

    const chunk = Buffer.alloc(64 * 1024, 0x20);
    const count = Math.ceil(MAX_COMMAND_BODY_BYTES / chunk.length) + 2;
    for (let i = 0; i < count; i++) req.write(chunk);
    req.end();
  });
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
  it("rejects an oversized Content-Length with 413 and keeps serving", async () => {
    await withServer(unavailableCdp(), async (port) => {
      const declaredLength = MAX_COMMAND_BODY_BYTES + 15 * 1024 * 1024; // 16 MiB
      const res = await postDeclaredOversized(port, declaredLength);
      assert.equal(res.status, 413);
      assert.equal(res.body?.error?.message, EXPECTED_LIMIT_MESSAGE);

      const status = await getStatus(port);
      assert.equal(status.status, 200, "server must stay alive after rejecting a large body");
    });
  });

  it("rejects a chunked body exceeding the limit without Content-Length", async () => {
    await withServer(unavailableCdp(), async (port) => {
      const res = await postChunkedOversized(port);
      assert.equal(res.status, 413);
      assert.equal(res.body?.error?.message, EXPECTED_LIMIT_MESSAGE);

      const status = await getStatus(port);
      assert.equal(status.status, 200, "server must stay alive after rejecting a chunked large body");
    });
  });
});
