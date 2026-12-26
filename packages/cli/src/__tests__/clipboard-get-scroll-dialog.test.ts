import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Request, Response } from "@bb-browser/shared";
import { clipboardCommand } from "../commands/clipboard.js";
import { dialogCommand } from "../commands/dialog.js";
import { getCommand } from "../commands/get.js";
import { scrollCommand } from "../commands/scroll.js";
import { selectCommand } from "../commands/select.js";

function captureConsoleLog(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  return {
    lines,
    restore: () => {
      console.log = orig;
    },
  };
}

describe("CLI clipboard, dialog status/disarm, get attr/count/box, scroll targeting", () => {
  it("clipboard read and write send expected requests and validate args", async () => {
    const sent: Request[] = [];
    const cap = captureConsoleLog();
    try {
      await clipboardCommand("read", undefined, {
        tabId: "t1",
        ensure: async () => {},
        send: async (req): Promise<Response> => {
          sent.push(req);
          return { result: { value: "clip-text", tab: "t1" } };
        },
      });
      await clipboardCommand("write", "new-text", {
        tabId: "t1",
        ensure: async () => {},
        send: async (req): Promise<Response> => {
          sent.push(req);
          return { result: { tab: "t1" } };
        },
      });
    } finally {
      cap.restore();
    }

    assert.deepEqual(sent[0], { method: "clipboard", action: "read", tabId: "t1" });
    assert.deepEqual(sent[1], { method: "clipboard", action: "write", text: "new-text", tabId: "t1" });
    assert.equal(cap.lines[0], "clip-text");
    assert.match(cap.lines[1], /已写入剪贴板/);

    await assert.rejects(
      clipboardCommand("write", undefined, { ensure: async () => {} }),
      /clipboard write/,
    );
    await assert.rejects(
      clipboardCommand("copy", undefined, { ensure: async () => {} }),
      /clipboard read/,
    );
  });

  it("dialog status and disarm render text and JSON output", async () => {
    const sent: Request[] = [];
    const cap = captureConsoleLog();
    try {
      await dialogCommand("status", undefined, {
        tabId: "t1",
        ensure: async () => {},
        send: async (req): Promise<Response> => {
          sent.push(req);
          return {
            result: {
              tab: "t1",
              dialogInfo: {
                type: "confirm",
                message: "Proceed?",
                handled: false,
                pendingDialog: { type: "confirm", message: "Proceed?" },
                dialogHandler: { accept: true },
                autoDialog: true,
              },
            },
          };
        },
      });

      await dialogCommand("disarm", undefined, {
        tabId: "t1",
        ensure: async () => {},
        send: async (req): Promise<Response> => {
          sent.push(req);
          return {
            result: {
              tab: "t1",
              dialogInfo: {
                type: "disarmed",
                message: "Dialog handler disarmed",
                handled: false,
                wasArmed: true,
              },
            },
          };
        },
      });
    } finally {
      cap.restore();
    }

    assert.deepEqual(sent[0], {
      method: "dialog",
      dialogResponse: "status",
      promptText: undefined,
      tabId: "t1",
    });
    assert.deepEqual(sent[1], {
      method: "dialog",
      dialogResponse: "disarm",
      promptText: undefined,
      tabId: "t1",
    });
    assert.ok(cap.lines.some((l) => l.includes("confirm") && l.includes("Proceed?")));
    assert.ok(cap.lines.some((l) => l.includes("accept")));
    assert.ok(cap.lines.some((l) => l.includes("已启用")));
    assert.ok(cap.lines.some((l) => l.includes("已解除对话框处理器")));
  });

  it("get attr, count, and box send expected requests and format output", async () => {
    const sent: Request[] = [];
    const cap = captureConsoleLog();
    try {
      await getCommand("href", "@5", {
        tabId: "t1",
        ensure: async () => {},
        send: async (req): Promise<Response> => {
          sent.push(req);
          return { result: { value: "https://example.com", tab: "t1" } };
        },
      });
      await getCommand("count", ".card", {
        tabId: "t1",
        ensure: async () => {},
        send: async (req): Promise<Response> => {
          sent.push(req);
          return { result: { count: 0, tab: "t1" } };
        },
      });
      await getCommand("box", "@5", {
        tabId: "t1",
        ensure: async () => {},
        send: async (req): Promise<Response> => {
          sent.push(req);
          return { result: { box: { x: 1, y: 2, width: 30, height: 40 }, tab: "t1" } };
        },
      });
      await getCommand("box", "#hero", {
        tabId: "t1",
        ensure: async () => {},
        send: async (req): Promise<Response> => {
          sent.push(req);
          return { result: { box: { x: 5, y: 6, width: 70, height: 80 }, tab: "t1" } };
        },
      });
    } finally {
      cap.restore();
    }

    assert.deepEqual(sent[0], { method: "get", attribute: "href", ref: "5", tabId: "t1" });
    assert.deepEqual(sent[1], { method: "get", attribute: "count", selector: ".card", tabId: "t1" });
    assert.deepEqual(sent[2], { method: "get", attribute: "box", ref: "5", tabId: "t1" });
    assert.deepEqual(sent[3], { method: "get", attribute: "box", selector: "#hero", tabId: "t1" });
    assert.equal(cap.lines[0], "https://example.com");
    assert.equal(cap.lines[1], "0");
    assert.equal(cap.lines[2], "x=1 y=2 width=30 height=40");
    assert.equal(cap.lines[3], "x=5 y=6 width=70 height=80");
  });

  it("scroll into-view and directional scroll --selector send expected requests", async () => {
    const sent: Request[] = [];
    const cap = captureConsoleLog();
    try {
      await scrollCommand("into-view", "@7", {
        tabId: "t1",
        ensure: async () => {},
        send: async (req): Promise<Response> => {
          sent.push(req);
          return { result: { tab: "t1" } };
        },
      });
      await scrollCommand("into-view", "#footer", {
        tabId: "t1",
        ensure: async () => {},
        send: async (req): Promise<Response> => {
          sent.push(req);
          return { result: { tab: "t1" } };
        },
      });
      await scrollCommand("down", "250", {
        tabId: "t1",
        selector: ".pane",
        ensure: async () => {},
        send: async (req): Promise<Response> => {
          sent.push(req);
          return { result: { tab: "t1" } };
        },
      });
    } finally {
      cap.restore();
    }

    assert.deepEqual(sent[0], { method: "scroll", direction: "into-view", ref: "7", tabId: "t1" });
    assert.deepEqual(sent[1], { method: "scroll", direction: "into-view", selector: "#footer", tabId: "t1" });
    assert.deepEqual(sent[2], {
      method: "scroll",
      direction: "down",
      pixels: 250,
      selector: ".pane",
      tabId: "t1",
    });
  });

  it("get text, value, and html require ref locally before contacting the daemon", async () => {
    let ensured = false;
    let sent = false;
    for (const attr of ["text", "value", "html"] as const) {
      await assert.rejects(
        getCommand(attr, undefined, {
          tabId: "t1",
          ensure: async () => {
            ensured = true;
          },
          send: async () => {
            sent = true;
            return { result: {} };
          },
        }),
        new RegExp(`get ${attr} 需要 ref 参数`),
      );
    }
    assert.equal(ensured, false, "local ref validation must fail before ensuring daemon");
    assert.equal(sent, false, "local ref validation must fail before sending command");
  });

  it("selectCommand displays the daemon-confirmed value and rejects daemon errors", async () => {
    const cap = captureConsoleLog();
    try {
      await selectCommand("@4", "us", {
        tabId: "t1",
        ensure: async () => {},
        send: async (): Promise<Response> => ({
          result: { value: "US-confirmed", tab: "t1" },
        }),
      });
    } finally {
      cap.restore();
    }
    assert.equal(cap.lines[0], '已选择: "US-confirmed"');

    await assert.rejects(
      selectCommand("@4", "missing", {
        tabId: "t1",
        ensure: async () => {},
        send: async (): Promise<Response> => ({
          error: { message: 'Option value "missing" not found in <select> ref @4.' },
        }),
      }),
      /Option value "missing" not found/,
    );
  });
});
