/**
 * #181: `eval --scoped` must reach the daemon only when explicitly requested.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Request, Response } from "@bb-browser/shared";
import { evalCommand } from "../commands/eval.js";

const noEnsure = async () => {};

describe("evalCommand scoped forwarding (#181)", () => {
  it("only sets scoped: true on the request when --scoped is active", async () => {
    const requests: Request[] = [];
    const send = async (request: Request): Promise<Response> => {
      requests.push(request);
      return { result: { result: 1 } };
    };
    const realLog = console.log;
    console.log = () => {};
    try {
      await evalCommand("1+1", { tabId: "t1", scoped: true, send, ensure: noEnsure });
      await evalCommand("1+1", { tabId: "t1", send, ensure: noEnsure });
      await evalCommand("1+1", { tabId: "t1", scoped: false, send, ensure: noEnsure });
    } finally {
      console.log = realLog;
    }

    assert.deepEqual(
      requests.map((request) => request.scoped),
      [true, undefined, undefined],
    );
    assert.ok(requests.every((request) => request.method === "eval"));
  });

  it("passes the scoped flag together with --args", async () => {
    const requests: Request[] = [];
    const send = async (request: Request): Promise<Response> => {
      requests.push(request);
      return { result: { result: 7 } };
    };
    const realLog = console.log;
    console.log = () => {};
    try {
      await evalCommand("(a) => a.x", {
        tabId: "t1",
        args: '{"x":7}',
        scoped: true,
        send,
        ensure: noEnsure,
      });
    } finally {
      console.log = realLog;
    }

    assert.equal(requests[0]?.scoped, true);
    assert.deepEqual(requests[0]?.args, { x: 7 });
  });
});
