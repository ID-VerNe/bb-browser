/**
 * CLI readiness waits for snap/open/click (#201 item 3).
 *
 * These waits are orchestrated over the existing eval/network commands and run
 * after navigation-triggering commands have returned. They must not change the
 * command's own request shape or retry the original click/open action.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Request, Response, ResponseData } from "@bb-browser/shared";
import { snapshotCommand } from "../commands/snapshot.js";
import { openCommand } from "../commands/open.js";
import { clickCommand } from "../commands/click.js";
import { gotoCommand } from "../commands/goto.js";
import { fillCommand } from "../commands/fill.js";
import { typeCommand } from "../commands/type.js";
import { pressCommand } from "../commands/press.js";
import { CliCommandError } from "../cli-errors.js";
import { parseArgs } from "../parse-args.js";

const noEnsure = async () => {};

function snapshotResponse(): Response {
  return {
    result: {
      title: "Add Actions secret",
      url: "https://github.com/example/repo/settings/secrets/actions/new",
      snapshotData: { snapshot: "button [ref=0]", refs: { "0": { role: "button" } } },
    },
  };
}

function openResponse(tab = "ab12"): Response {
  return {
    result: {
      tab,
      tabId: `target-${tab}`,
      url: "https://github.com/example/repo/settings/secrets/actions/new",
      title: "Add Actions secret",
    },
  };
}

function clickResponse(tab = "ab12"): Response {
  return {
    result: { tab, role: "button", name: "New repository secret" } as ResponseData,
  };
}

function evalTrue(): Response {
  return { result: { result: true } };
}

describe("snap readiness waits", () => {
  it("polls until the predicate is true before sending snap", async () => {
    const requests: Request[] = [];
    let evalIndex = 0;
    const send = async (request: Request): Promise<Response> => {
      requests.push(request);
      if (request.method === "eval") {
        return evalIndex++ === 0
          ? { result: { result: false } }
          : evalTrue();
      }
      return snapshotResponse();
    };

    await snapshotCommand({
      tabId: "ab12",
      waitFor: "document.querySelectorAll('input').length > 0",
      timeoutMs: 1000,
      ensure: noEnsure,
      send,
    });

    assert.deepEqual(requests.map(request => request.method), ["eval", "eval", "snap"]);
    assert.equal(requests[0].tabId, "ab12");
    assert.equal(requests.at(-1)?.method, "snap");
  });

  it("waits for network idle before snap", async () => {
    const requests: Request[] = [];
    const send = async (request: Request): Promise<Response> => {
      requests.push(request);
      if (request.method === "network") {
        return { result: { pendingRequests: 0, networkRequests: [], tab: "ab12", cursor: 0 } };
      }
      return snapshotResponse();
    };

    await snapshotCommand({
      tabId: "ab12",
      waitNetworkIdle: true,
      timeoutMs: 1000,
      ensure: noEnsure,
      send,
    });

    assert.equal(requests[0].method, "network");
    assert.equal(requests.at(-1)?.method, "snap");
  });

  it("does not send snap when the predicate times out", async () => {
    const requests: Request[] = [];
    const send = async (request: Request): Promise<Response> => {
      requests.push(request);
      if (request.method === "eval") return { result: { result: false } };
      return snapshotResponse();
    };

    await assert.rejects(
      snapshotCommand({
        tabId: "ab12",
        waitFor: "document.querySelectorAll('input').length > 0",
        timeoutMs: 20,
        ensure: noEnsure,
        send,
      }),
      /Timed out after 20ms waiting for:/,
    );
    assert.equal(requests.some(request => request.method === "snap"), false);
  });

  it("retries a destroyed execution context during navigation", async () => {
    const requests: Request[] = [];
    let evalIndex = 0;
    const send = async (request: Request): Promise<Response> => {
      requests.push(request);
      if (request.method !== "eval") return snapshotResponse();
      evalIndex += 1;
      if (evalIndex === 1) {
        return { error: { message: "Execution context was destroyed" } };
      }
      return evalTrue();
    };

    await snapshotCommand({
      tabId: "ab12",
      waitFor: "document.querySelectorAll('input').length > 0",
      timeoutMs: 1000,
      ensure: noEnsure,
      send,
    });

    assert.equal(requests.filter(request => request.method === "eval").length, 2);
    assert.equal(requests.at(-1)?.method, "snap");
  });

  it("does not retry a real predicate expression error", async () => {
    const requests: Request[] = [];
    const send = async (request: Request): Promise<Response> => {
      requests.push(request);
      if (request.method === "eval") {
        return { error: { message: "ReferenceError: missing is not defined" } };
      }
      return snapshotResponse();
    };

    await assert.rejects(
      snapshotCommand({
        tabId: "ab12",
        waitFor: "missing.value",
        timeoutMs: 1000,
        ensure: noEnsure,
        send,
      }),
      /--wait-for failed: ReferenceError/,
    );
    assert.equal(requests.some(request => request.method === "snap"), false);
  });

  it("validates timeout before ensuring the daemon", async () => {
    let ensured = 0;
    const ensure = async () => { ensured += 1; };
    const send = async (): Promise<Response> => snapshotResponse();

    await assert.rejects(
      snapshotCommand({ tabId: "ab12", timeoutMs: 0, waitFor: "true", ensure, send }),
      /--timeout must be a positive number/,
    );
    assert.equal(ensured, 0);
  });
});

describe("open readiness waits", () => {
  it("uses the returned short tab ID for a new tab", async () => {
    const requests: Request[] = [];
    let evalIndex = 0;
    const send = async (request: Request): Promise<Response> => {
      requests.push(request);
      if (request.method === "open") return openResponse("newtab");
      if (request.method === "eval") {
        return evalIndex++ === 0 ? { result: { result: false } } : evalTrue();
      }
      throw new Error(`unexpected request: ${request.method}`);
    };

    await openCommand("https://github.com/example/repo/settings/secrets/actions/new", {
      waitFor: "document.querySelectorAll('input').length > 0",
      timeoutMs: 1000,
      ensure: noEnsure,
      send,
    });

    assert.equal(requests[0].method, "open");
    assert.equal(requests[1].method, "eval");
    assert.equal(requests[1].tabId, "newtab");
  });

  it("attaches the created tab id to a predicate wait timeout (#208)", async () => {
    const requests: Request[] = [];
    const send = async (request: Request): Promise<Response> => {
      requests.push(request);
      if (request.method === "open") return openResponse("abcd");
      if (request.method === "eval") return { result: { result: false } };
      throw new Error(`unexpected request: ${request.method}`);
    };

    await assert.rejects(
      openCommand("https://example.com", {
        waitFor: "false",
        timeoutMs: 20,
        ensure: noEnsure,
        send,
      }),
      (error: unknown) => {
        assert.ok(error instanceof CliCommandError, "wait timeout should carry tab context");
        assert.match(error.message, /Timed out after 20ms waiting for: false/);
        assert.equal(error.context.tab, "abcd");
        assert.equal(error.context.tabId, "target-abcd");
        assert.ok(error.cause, "original wait error should be preserved as cause");
        return true;
      },
    );

    // The open request itself was sent exactly once and the tab was created.
    assert.equal(requests.filter(request => request.method === "open").length, 1);
  });

  it("attaches the tab id when network-idle wait times out (#208)", async () => {
    const send = async (request: Request): Promise<Response> => {
      if (request.method === "open") return openResponse("abcd");
      if (request.method === "network") {
        // Pending requests never drain, so the idle deadline expires.
        return {
          result: { pendingRequests: 2, networkRequests: [], tab: "abcd", cursor: 0 },
        };
      }
      throw new Error(`unexpected request: ${request.method}`);
    };

    await assert.rejects(
      openCommand("https://example.com", {
        waitNetworkIdle: true,
        timeoutMs: 20,
        ensure: noEnsure,
        send,
      }),
      (error: unknown) =>
        error instanceof CliCommandError &&
        error.message.includes("waiting for network idle") &&
        error.context.tab === "abcd",
    );
  });

  it("waits for network idle after opening", async () => {
    const requests: Request[] = [];
    const send = async (request: Request): Promise<Response> => {
      requests.push(request);
      if (request.method === "open") return openResponse();
      if (request.method === "network") {
        return { result: { pendingRequests: 0, networkRequests: [], tab: "ab12", cursor: 0 } };
      }
      throw new Error(`unexpected request: ${request.method}`);
    };

    await openCommand("https://example.com", {
      waitNetworkIdle: true,
      timeoutMs: 1000,
      ensure: noEnsure,
      send,
    });

    assert.equal(requests[0].method, "open");
    assert.ok(requests.length > 1, "network idle should poll more than once");
    assert.ok(
      requests.slice(1).every(request => request.method === "network"),
      "all post-open requests should be network polls",
    );
  });
});

describe("click readiness waits", () => {
  it("waits after a successful click without sending another click", async () => {
    const requests: Request[] = [];
    let evalIndex = 0;
    const send = async (request: Request): Promise<Response> => {
      requests.push(request);
      if (request.method === "click") return clickResponse();
      if (request.method === "eval") {
        return evalIndex++ === 0 ? { result: { result: false } } : evalTrue();
      }
      throw new Error(`unexpected request: ${request.method}`);
    };

    await clickCommand("3", {
      tabId: "ab12",
      waitFor: "document.querySelectorAll('input').length > 0",
      timeoutMs: 1000,
      ensure: noEnsure,
      send,
    });

    assert.deepEqual(requests.map(request => request.method), ["click", "eval", "eval"]);
    assert.equal(requests.filter(request => request.method === "click").length, 1);
  });

  it("does not repeat the click when the wait times out", async () => {
    const requests: Request[] = [];
    const send = async (request: Request): Promise<Response> => {
      requests.push(request);
      if (request.method === "click") return clickResponse();
      if (request.method === "eval") return { result: { result: false } };
      throw new Error(`unexpected request: ${request.method}`);
    };

    await assert.rejects(
      clickCommand("3", {
        tabId: "ab12",
        waitFor: "document.querySelectorAll('input').length > 0",
        timeoutMs: 20,
        ensure: noEnsure,
        send,
      }),
      /Timed out after 20ms waiting for:/,
    );
    assert.equal(requests.filter(request => request.method === "click").length, 1);
  });

  it("retries context destruction after a navigation click", async () => {
    const requests: Request[] = [];
    let evalIndex = 0;
    const send = async (request: Request): Promise<Response> => {
      requests.push(request);
      if (request.method === "click") return clickResponse();
      if (request.method === "eval") {
        evalIndex += 1;
        if (evalIndex === 1) {
          return { error: { message: "Cannot find context with specified id" } };
        }
        return evalTrue();
      }
      throw new Error(`unexpected request: ${request.method}`);
    };

    await clickCommand("3", {
      tabId: "ab12",
      waitFor: "document.querySelectorAll('input').length > 0",
      timeoutMs: 1000,
      ensure: noEnsure,
      send,
    });

    assert.equal(requests.filter(request => request.method === "click").length, 1);
    assert.equal(requests.filter(request => request.method === "eval").length, 2);
  });
});

describe("goto, fill, type, and press readiness waits (#290)", () => {
  it("goto polls the predicate after navigating and retries transient errors", async () => {
    const requests: Request[] = [];
    let evalIndex = 0;
    const send = async (request: Request): Promise<Response> => {
      requests.push(request);
      if (request.method === "goto") {
        return { result: { tab: "ab12", url: "https://example.com/dashboard" } };
      }
      if (request.method === "eval") {
        evalIndex += 1;
        if (evalIndex === 1) {
          return { error: { message: "Execution context was destroyed" } };
        }
        return evalTrue();
      }
      throw new Error(`unexpected request: ${request.method}`);
    };

    await gotoCommand("https://example.com/dashboard", {
      tabId: "ab12",
      waitFor: "document.querySelector('.ready') !== null",
      timeoutMs: 1000,
      ensure: noEnsure,
      send,
    });

    assert.deepEqual(requests.map(r => r.method), ["goto", "eval", "eval"]);
    assert.equal(requests[1].tabId, "ab12");
  });

  it("goto validates timeout before ensuring the daemon", async () => {
    let ensured = 0;
    await assert.rejects(
      gotoCommand("https://example.com", {
        tabId: "ab12",
        timeoutMs: 0,
        waitNetworkIdle: true,
        ensure: async () => { ensured += 1; },
        send: async () => ({ result: { tab: "ab12", url: "https://example.com" } }),
      }),
      /--timeout must be a positive number/,
    );
    assert.equal(ensured, 0);
  });

  it("fill runs predicate then network-idle after filling", async () => {
    const requests: Request[] = [];
    const send = async (request: Request): Promise<Response> => {
      requests.push(request);
      if (request.method === "fill") return { result: { tab: "ab12" } };
      if (request.method === "eval") return evalTrue();
      if (request.method === "network") {
        return { result: { pendingRequests: 0, networkRequests: [], tab: "ab12", cursor: 0 } };
      }
      throw new Error(`unexpected request: ${request.method}`);
    };

    await fillCommand("@2", "react", {
      tabId: "ab12",
      waitFor: "document.querySelectorAll('[role=option]').length > 0",
      waitNetworkIdle: true,
      timeoutMs: 1000,
      ensure: noEnsure,
      send,
    });

    assert.equal(requests[0].method, "fill");
    assert.equal(requests[1].method, "eval");
    assert.ok(requests.slice(2).every(r => r.method === "network"));
  });

  it("type waits for network idle after typing", async () => {
    const requests: Request[] = [];
    const send = async (request: Request): Promise<Response> => {
      requests.push(request);
      if (request.method === "type") return { result: { tab: "ab12" } };
      if (request.method === "network") {
        return { result: { pendingRequests: 0, networkRequests: [], tab: "ab12", cursor: 0 } };
      }
      throw new Error(`unexpected request: ${request.method}`);
    };

    await typeCommand("@2", "hello", {
      tabId: "ab12",
      waitNetworkIdle: true,
      timeoutMs: 1000,
      ensure: noEnsure,
      send,
    });

    assert.equal(requests[0].method, "type");
    assert.ok(requests.length > 1 && requests.slice(1).every(r => r.method === "network"));
  });

  it("press waits for network idle before sending the key", async () => {
    const requests: Request[] = [];
    const send = async (request: Request): Promise<Response> => {
      requests.push(request);
      if (request.method === "network") {
        return { result: { pendingRequests: 0, networkRequests: [], tab: "ab12", cursor: 0 } };
      }
      return { result: { tab: "ab12" } };
    };

    await pressCommand("Enter", {
      tabId: "ab12",
      waitNetworkIdle: true,
      timeoutMs: 1000,
      ensure: noEnsure,
      send,
    });

    assert.equal(requests[0].method, "network");
    assert.equal(requests.at(-1)?.method, "press");
  });

  it("press validates timeout before ensuring the daemon", async () => {
    let ensured = 0;
    await assert.rejects(
      pressCommand("Enter", {
        tabId: "ab12",
        waitNetworkIdle: true,
        timeoutMs: 0,
        ensure: async () => { ensured += 1; },
        send: async () => ({ result: { tab: "ab12" } }),
      }),
      /--timeout must be a positive number/,
    );
    assert.equal(ensured, 0);
  });
});

describe("CLI parsing for new wait flags", () => {
  const positionals: Record<string, string[]> = {
    open: ["https://example.com"],
    goto: ["https://example.com"],
    snap: ["3"],
    click: ["3"],
    dblclick: ["3"],
    fill: ["3", "hello"],
    type: ["3", "hello"],
    press: ["Enter"],
  };

  for (const command of Object.keys(positionals)) {
    it(`parses wait options for ${command}`, () => {
      const parsed = parseArgs([
        "node",
        "bb-browser",
        command,
        ...positionals[command],
        "--wait-for",
        "true",
        "--wait-network-idle",
        "--timeout",
        "2500",
        "--tab",
        "ab12",
      ]);

      assert.equal(parsed.command, command);
      assert.equal(parsed.flags.waitFor, "true");
      assert.equal(parsed.flags.waitNetworkIdle, true);
      assert.equal(parsed.flags.timeoutRaw, "2500");
      assert.equal(parsed.flags.tab, "ab12");
    });
  }
});
