import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Request, Response } from "@bb-browser/shared";
import { frameCommand, frameListCommand, frameMainCommand } from "../commands/frame.js";

function captureConsoleLog(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map((a) => String(a)).join(" "));
  };
  return {
    lines,
    restore: () => {
      console.log = origLog;
    },
  };
}

describe("frame CLI commands", () => {
  it("frameListCommand sends frame_list and formats main, same-origin, cross-origin, and active frames", async () => {
    const sent: Request[] = [];
    const send = async (req: Request): Promise<Response> => {
      sent.push(req);
      return {
        result: {
          frames: [
            {
              frameId: "F-MAIN",
              url: "http://127.0.0.1:8000/top",
              name: "",
              origin: "same-origin",
              isMain: true,
              isActive: false,
              depth: 0,
            },
            {
              frameId: "F-SAME",
              parentFrameId: "F-MAIN",
              url: "http://127.0.0.1:8000/same",
              name: "sameFrame",
              origin: "same-origin",
              isMain: false,
              isActive: false,
              depth: 1,
            },
            {
              frameId: "F-OOPIF",
              parentFrameId: "F-MAIN",
              url: "http://localhost:8000/cross",
              name: "crossFrame",
              origin: "cross-origin",
              isMain: false,
              isActive: true,
              depth: 1,
            },
          ],
        },
      };
    };

    const cap = captureConsoleLog();
    try {
      await frameListCommand({ tabId: 3, ensure: async () => {}, send });
    } finally {
      cap.restore();
    }

    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0], { method: "frame_list", tabId: 3 });
    assert.equal(cap.lines.length, 3);
    assert.equal(cap.lines[0], "  [main] F-MAIN http://127.0.0.1:8000/top");
    assert.equal(cap.lines[1], '    [same-origin] F-SAME name="sameFrame" http://127.0.0.1:8000/same');
    assert.equal(cap.lines[2], '  * [cross-origin] F-OOPIF name="crossFrame" http://localhost:8000/cross');
  });

  it("frameListCommand emits JSON when --json is set", async () => {
    const send = async (): Promise<Response> => ({
      result: {
        frames: [
          {
            frameId: "F-MAIN",
            url: "https://example.com/",
            name: "",
            origin: "same-origin",
            isMain: true,
            isActive: true,
            depth: 0,
          },
        ],
      },
    });

    const cap = captureConsoleLog();
    try {
      await frameListCommand({ json: true, ensure: async () => {}, send });
    } finally {
      cap.restore();
    }

    const parsed = JSON.parse(cap.lines.join("\n"));
    assert.equal(parsed.result.frames.length, 1);
    assert.equal(parsed.result.frames[0].frameId, "F-MAIN");
  });

  it("frameCommand sends selector and includes origin tag when present", async () => {
    const sent: Request[] = [];
    const send = async (req: Request): Promise<Response> => {
      sent.push(req);
      return {
        result: {
          frameInfo: {
            frameId: "F-OOPIF",
            url: "http://localhost:8000/cross",
            origin: "cross-origin",
          },
        },
      };
    };

    const cap = captureConsoleLog();
    try {
      await frameCommand("#cross-origin", { tabId: 2, ensure: async () => {}, send });
    } finally {
      cap.restore();
    }

    assert.deepEqual(sent[0], { method: "frame", selector: "#cross-origin", tabId: 2 });
    assert.equal(
      cap.lines[0],
      "已切换到 frame: #cross-origin (http://localhost:8000/cross) [cross-origin]",
    );
  });

  it("frameMainCommand sends frame_main and prints confirmation", async () => {
    const sent: Request[] = [];
    const send = async (req: Request): Promise<Response> => {
      sent.push(req);
      return { result: {} };
    };

    const cap = captureConsoleLog();
    try {
      await frameMainCommand({ tabId: 2, ensure: async () => {}, send });
    } finally {
      cap.restore();
    }

    assert.deepEqual(sent[0], { method: "frame_main", tabId: 2 });
    assert.equal(cap.lines[0], "已返回主 frame");
  });
});
