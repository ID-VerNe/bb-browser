/**
 * Unit tests for shared `--json` output handling and non-zero exit codes
 * across the 20 migrated CLI command modules.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Request, Response } from "@bb-browser/shared";
import { emitJsonResponse } from "../json-output.js";
import { CliCommandError } from "../cli-errors.js";
import { consoleCommand } from "../commands/console.js";
import { errorsCommand } from "../commands/errors.js";
import { cookiesCommand } from "../commands/cookies.js";
import { sourceCommand } from "../commands/source.js";
import { traceCommand } from "../commands/trace.js";
import { hoverCommand } from "../commands/hover.js";
import { snapshotCommand } from "../commands/snapshot.js";
import { fillCommand } from "../commands/fill.js";
import { typeCommand } from "../commands/type.js";
import { selectCommand } from "../commands/select.js";
import { pressCommand } from "../commands/press.js";
import { scrollCommand } from "../commands/scroll.js";
import { gotoCommand } from "../commands/goto.js";
import { getCommand } from "../commands/get.js";
import { closeCommand } from "../commands/close.js";
import { backCommand, forwardCommand, reloadCommand } from "../commands/nav.js";
import { frameCommand, frameMainCommand } from "../commands/frame.js";
import { dialogCommand } from "../commands/dialog.js";
import { tabCommand } from "../commands/tab.js";
import { downloadCommand } from "../commands/download.js";

const noEnsure = async (): Promise<void> => {};

async function captureJsonCall(
  fn: () => Promise<void> | void,
  initialExitCode?: number,
): Promise<{ logs: string[]; exitCode: typeof process.exitCode }> {
  const logs: string[] = [];
  const originalLog = console.log;
  const originalExitCode = process.exitCode;
  console.log = (...parts: unknown[]) => {
    logs.push(parts.map(String).join(" "));
  };
  process.exitCode = initialExitCode;
  try {
    await fn();
    return { logs, exitCode: process.exitCode };
  } finally {
    console.log = originalLog;
    process.exitCode = originalExitCode;
  }
}

describe("emitJsonResponse", () => {
  it("prints compact JSON and leaves process.exitCode unchanged on success", async () => {
    const response: Response = { result: { tab: "3ef9", title: "Example" } };
    const { logs, exitCode } = await captureJsonCall(() => {
      emitJsonResponse(response);
    });

    assert.deepEqual(logs, [JSON.stringify(response)]);
    assert.equal(exitCode, undefined);
  });

  it("preserves an existing process.exitCode on success", async () => {
    const response: Response = { result: { tab: "3ef9" } };
    const { logs, exitCode } = await captureJsonCall(() => {
      emitJsonResponse(response);
    }, 0);

    assert.deepEqual(logs, [JSON.stringify(response)]);
    assert.equal(exitCode, 0);
  });

  it("prints compact JSON and sets process.exitCode = 1 when response.error is present", async () => {
    const response: Response = { error: { message: "Tab not found" } };
    const { logs, exitCode } = await captureJsonCall(() => {
      emitJsonResponse(response);
    });

    assert.deepEqual(logs, [JSON.stringify(response)]);
    assert.equal(exitCode, 1);
  });

  it("prints 2-space pretty JSON when pretty: true is passed", async () => {
    const response: Response = { error: { message: "Unknown ref: 0" } };
    const { logs, exitCode } = await captureJsonCall(() => {
      emitJsonResponse(response, { pretty: true });
    });

    assert.deepEqual(logs, [JSON.stringify(response, null, 2)]);
    assert.equal(exitCode, 1);
  });

  it("prints 2-space pretty JSON and leaves process.exitCode unchanged on success", async () => {
    const response: Response = { result: { tab: "3ef9", url: "https://example.com" } };
    const { logs, exitCode } = await captureJsonCall(() => {
      emitJsonResponse(response, { pretty: true });
    });

    assert.deepEqual(logs, [JSON.stringify(response, null, 2)]);
    assert.equal(exitCode, undefined);
  });
});

interface MigratedCommandCase {
  name: string;
  pretty: boolean;
  invoke: (send: (request: Request) => Promise<Response>) => Promise<void>;
}

const MIGRATED_COMMANDS: MigratedCommandCase[] = [
  // 5 early-return modules (compact JSON)
  {
    name: "console",
    pretty: false,
    invoke: (send) => consoleCommand({ json: true, tabId: "t1", send }),
  },
  {
    name: "errors",
    pretty: false,
    invoke: (send) => errorsCommand({ json: true, tabId: "t1", send }),
  },
  {
    name: "cookies",
    pretty: false,
    invoke: (send) => cookiesCommand({ json: true, tabId: "t1", send }),
  },
  {
    name: "source",
    pretty: false,
    invoke: (send) => sourceCommand("grep", "api", { json: true, tabId: "t1", send }),
  },
  {
    name: "trace",
    pretty: false,
    invoke: (send) => traceCommand("status", { json: true, tabId: "t1", send }),
  },

  // 15 branch-only modules (pretty-printed JSON)
  {
    name: "hover",
    pretty: true,
    invoke: (send) => hoverCommand("@0", { json: true, tabId: "t1", send, ensure: noEnsure }),
  },
  {
    name: "snapshot",
    pretty: true,
    invoke: (send) => snapshotCommand({ json: true, tabId: "t1", send, ensure: noEnsure }),
  },
  {
    name: "fill",
    pretty: true,
    invoke: (send) => fillCommand("@0", "hello", { json: true, tabId: "t1", send, ensure: noEnsure }),
  },
  {
    name: "type",
    pretty: true,
    invoke: (send) => typeCommand("@0", "hello", { json: true, tabId: "t1", send, ensure: noEnsure }),
  },
  {
    name: "select",
    pretty: true,
    invoke: (send) => selectCommand("@0", "opt1", { json: true, tabId: "t1", send, ensure: noEnsure }),
  },
  {
    name: "press",
    pretty: true,
    invoke: (send) => pressCommand("Enter", { json: true, tabId: "t1", send, ensure: noEnsure }),
  },
  {
    name: "scroll",
    pretty: true,
    invoke: (send) => scrollCommand("down", "300", { json: true, tabId: "t1", send, ensure: noEnsure }),
  },
  {
    name: "goto",
    pretty: true,
    invoke: (send) => gotoCommand("https://example.com", { json: true, tabId: "t1", send, ensure: noEnsure }),
  },
  {
    name: "get",
    pretty: true,
    invoke: (send) => getCommand("title", undefined, { json: true, tabId: "t1", send, ensure: noEnsure }),
  },
  {
    name: "close",
    pretty: true,
    invoke: (send) => closeCommand({ json: true, tabId: "t1", send, ensure: noEnsure }),
  },
  {
    name: "nav (back)",
    pretty: true,
    invoke: (send) => backCommand({ json: true, tabId: "t1", send, ensure: noEnsure }),
  },
  {
    name: "nav (forward)",
    pretty: true,
    invoke: (send) => forwardCommand({ json: true, tabId: "t1", send, ensure: noEnsure }),
  },
  {
    name: "nav (reload)",
    pretty: true,
    invoke: (send) => reloadCommand({ json: true, tabId: "t1", send, ensure: noEnsure }),
  },
  {
    name: "frame",
    pretty: true,
    invoke: (send) => frameCommand("iframe#main", { json: true, tabId: "t1", send, ensure: noEnsure }),
  },
  {
    name: "frame (main)",
    pretty: true,
    invoke: (send) => frameMainCommand({ json: true, tabId: "t1", send, ensure: noEnsure }),
  },
  {
    name: "dialog",
    pretty: true,
    invoke: (send) => dialogCommand("accept", undefined, { json: true, tabId: "t1", send, ensure: noEnsure }),
  },
  {
    name: "tab",
    pretty: true,
    invoke: (send) => tabCommand(["list"], { json: true, send, ensure: noEnsure }),
  },
  {
    name: "download",
    pretty: true,
    invoke: (send) =>
      downloadCommand("https://example.com/a.png", "out.png", {
        json: true,
        tabId: "t1",
        send,
        ensure: noEnsure,
      }),
  },
];

describe("migrated CLI commands --json error contract", () => {
  for (const cmd of MIGRATED_COMMANDS) {
    it(`${cmd.name}: throws a typed CliCommandError on daemon error instead of printing success`, async () => {
      const errorResponse: Response = {
        error: { message: `${cmd.name} failed` },
      };
      const send = async (): Promise<Response> => errorResponse;

      const { logs, exitCode } = await captureJsonCall(async () => {
        await assert.rejects(
          () => cmd.invoke(send),
          (err: unknown) => {
            assert.ok(err instanceof CliCommandError);
            assert.equal(err.message, `${cmd.name} failed`);
            return true;
          },
        );
      });

      assert.deepEqual(logs, []);
      assert.equal(exitCode, undefined);
    });

    it(`${cmd.name}: leaves process.exitCode unchanged and preserves JSON payload on success`, async () => {
      const okResponse: Response = {
        result: { tab: "t1" },
      };
      const send = async (): Promise<Response> => okResponse;

      const { logs, exitCode } = await captureJsonCall(() => cmd.invoke(send));

      const expected = cmd.pretty
        ? JSON.stringify(okResponse, null, 2)
        : JSON.stringify(okResponse);
      assert.deepEqual(logs, [expected]);
      assert.equal(exitCode, undefined);
    });
  }
});
