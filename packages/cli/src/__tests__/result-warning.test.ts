import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Response } from "@bb-browser/shared";
import { printResultWarning, setCliJsonOutputMode } from "../result-warning.js";
import { unwrapCommandResponse } from "../cli-errors.js";
import { evalCommand } from "../commands/eval.js";
import { clickCommand } from "../commands/click.js";
import { backCommand } from "../commands/nav.js";
import { closeCommand } from "../commands/close.js";

async function captureErrors(fn: () => Promise<void>): Promise<{ logs: string[]; errors: string[] }> {
  const logs: string[] = [];
  const errors: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  const originalExitCode = process.exitCode;
  console.log = (...parts: unknown[]) => { logs.push(parts.map(String).join(" ")); };
  console.error = (...parts: unknown[]) => { errors.push(parts.map(String).join(" ")); };
  try {
    await fn();
  } finally {
    console.log = originalLog;
    console.error = originalError;
    process.exitCode = originalExitCode;
  }
  return { logs, errors };
}

const warning =
  "疑似命中人机验证/风控插屏（title 匹配 just a moment）：当前页面可能不是目标内容。";

describe("printResultWarning", () => {
  it("prints result warnings to stderr in text mode", async () => {
    const { errors } = await captureErrors(async () => {
      printResultWarning({ result: { warning } } as Response);
    });
    assert.deepEqual(errors, [`提示：${warning}`]);
  });

  it("stays silent under --json and when there is no warning", async () => {
    const { errors } = await captureErrors(async () => {
      printResultWarning({ result: { warning } } as Response, { json: true });
      printResultWarning({ result: { result: "ok" } } as Response);
      printResultWarning({ error: { message: "boom" } } as Response);
    });
    assert.deepEqual(errors, []);
  });
});

describe("eval challenge warning output", () => {
  const send = async () => ({
    result: { result: "确认您是人类", warning },
  } as Response);

  it("keeps stdout data clean and warns on stderr in text mode", async () => {
    const { logs, errors } = await captureErrors(async () => {
      await evalCommand("document.body.innerText", {
        tabId: "t1",
        ensure: async () => {},
        send,
      });
    });
    assert.deepEqual(logs, ["确认您是人类"]);
    assert.deepEqual(errors, [`提示：${warning}`]);
  });

  it("includes the warning in JSON output without writing stderr", async () => {
    const { logs, errors } = await captureErrors(async () => {
      await evalCommand("document.body.innerText", {
        tabId: "t1",
        json: true,
        ensure: async () => {},
        send,
      });
    });
    const parsed = JSON.parse(logs.join("\n")) as { result: { warning: string; result: string } };
    assert.equal(parsed.result.warning, warning);
    assert.equal(parsed.result.result, "确认您是人类");
    assert.deepEqual(errors, []);
  });
});

describe("centralized warning delivery via unwrapCommandResponse", () => {
  it("emits result.warning once for click, back, and close in text mode and stays silent under --json", async () => {
    const sendWarn = async () => ({
      result: { warning, url: "https://example.com", title: "Example" },
    } as Response);

    for (const run of [
      () => clickCommand("1", { tabId: "t1", ensure: async () => {}, send: sendWarn }),
      () => backCommand({ tabId: "t1", ensure: async () => {}, send: sendWarn }),
      () => closeCommand({ tabId: "t1", ensure: async () => {}, send: sendWarn }),
    ]) {
      const { errors } = await captureErrors(run);
      assert.deepEqual(errors, [`提示：${warning}`]);
    }

    for (const runJson of [
      () => clickCommand("1", { tabId: "t1", json: true, ensure: async () => {}, send: sendWarn }),
      () => backCommand({ tabId: "t1", json: true, ensure: async () => {}, send: sendWarn }),
      () => closeCommand({ tabId: "t1", json: true, ensure: async () => {}, send: sendWarn }),
    ]) {
      const { errors } = await captureErrors(runJson);
      assert.deepEqual(errors, []);
    }
  });

  it("respects setCliJsonOutputMode and suppressWarning in unwrapCommandResponse", async () => {
    const resp = { result: { warning, ok: true } } as Response;

    setCliJsonOutputMode(true);
    try {
      const { errors } = await captureErrors(async () => {
        unwrapCommandResponse(resp);
      });
      assert.deepEqual(errors, []);
    } finally {
      setCliJsonOutputMode(false);
    }

    const suppressed = await captureErrors(async () => {
      unwrapCommandResponse(resp, "failed", { suppressWarning: true });
    });
    assert.deepEqual(suppressed.errors, []);

    const emitted = await captureErrors(async () => {
      unwrapCommandResponse(resp);
    });
    assert.deepEqual(emitted.errors, [`提示：${warning}`]);
  });
});
