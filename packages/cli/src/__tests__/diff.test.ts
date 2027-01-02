import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Request, Response } from "@bb-browser/shared";
import { CliUsageError } from "../cli-errors.js";
import { buildDiffRequest, diffCommand } from "../commands/diff.js";
import { parseArgs } from "../parse-args.js";

// Valid minimal 1x1 PNG (8-byte signature + IHDR + IDAT + IEND)
const MINIMAL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const MINIMAL_PNG_DATA_URL = `data:image/png;base64,${MINIMAL_PNG.toString("base64")}`;

function withCapturedLogs(fn: () => Promise<void>): Promise<string[]> {
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => {
    logs.push(args.map((a) => String(a)).join(" "));
  };
  return fn().finally(() => {
    console.log = origLog;
  }).then(() => logs);
}

describe("diff CLI validation (runs before contacting daemon / Chrome)", () => {
  it("rejects missing or unknown subcommand without calling daemon", async () => {
    let called = false;
    const send = async (): Promise<Response> => {
      called = true;
      return { result: {} };
    };

    await assert.rejects(() => diffCommand([], { send }), CliUsageError);
    await assert.rejects(() => diffCommand(["unknown"], { send }), CliUsageError);
    assert.equal(called, false);
  });

  it("rejects invalid --threshold values outside [0, 1] without calling daemon", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bb-cli-diff-"));
    try {
      const basePath = path.join(tmp, "ref.png");
      fs.writeFileSync(basePath, MINIMAL_PNG);

      let called = false;
      const send = async (): Promise<Response> => {
        called = true;
        return { result: {} };
      };

      for (const bad of ["-0.1", "1.1", "abc", "", "NaN"]) {
        await assert.rejects(
          () =>
            diffCommand(["screenshot"], {
              baseline: basePath,
              threshold: bad,
              tabId: "t1",
              send,
            }),
          CliUsageError,
        );
        await assert.rejects(
          () =>
            diffCommand(["url", "https://a.example", "https://b.example"], {
              screenshot: true,
              threshold: bad,
              send,
            }),
          CliUsageError,
        );
      }
      assert.equal(called, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects missing baseline file, non-PNG baseline, missing --tab, and mutually exclusive scopes", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bb-cli-diff-"));
    try {
      const txtPath = path.join(tmp, "not-a-png.png");
      fs.writeFileSync(txtPath, "hello world");
      const pngPath = path.join(tmp, "valid.png");
      fs.writeFileSync(pngPath, MINIMAL_PNG);

      let called = false;
      const send = async (): Promise<Response> => {
        called = true;
        return { result: {} };
      };

      // Missing --tab
      await assert.rejects(
        () => diffCommand(["screenshot"], { baseline: pngPath, send }),
        CliUsageError,
      );
      // Missing --baseline
      await assert.rejects(
        () => diffCommand(["screenshot"], { tabId: "t1", send }),
        CliUsageError,
      );
      // Non-existent baseline file
      await assert.rejects(
        () =>
          diffCommand(["screenshot"], {
            baseline: path.join(tmp, "does-not-exist.png"),
            tabId: "t1",
            send,
          }),
        CliUsageError,
      );
      // Non-PNG baseline file
      await assert.rejects(
        () => diffCommand(["screenshot"], { baseline: txtPath, tabId: "t1", send }),
        CliUsageError,
      );
      // Mutually exclusive --full and --selector
      await assert.rejects(
        () =>
          diffCommand(["screenshot"], {
            baseline: pngPath,
            full: true,
            selector: "#main",
            tabId: "t1",
            send,
          }),
        CliUsageError,
      );
      // diff url missing --screenshot or URLs
      await assert.rejects(
        () => diffCommand(["url", "https://a.example", "https://b.example"], { send }),
        CliUsageError,
      );
      await assert.rejects(
        () => diffCommand(["url", "https://a.example"], { screenshot: true, send }),
        CliUsageError,
      );
      assert.equal(called, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("diff CLI request builder & output formatting", () => {
  it("builds diff screenshot and diff url requests from parsed argv", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bb-cli-diff-"));
    try {
      const basePath = path.join(tmp, "ref.png");
      fs.writeFileSync(basePath, MINIMAL_PNG);

      const parsedShot = parseArgs([
        "node",
        "bb-browser",
        "diff",
        "screenshot",
        "--baseline",
        basePath,
        "--threshold",
        "0.05",
        "--ref",
        "@12",
        "--tab",
        "abcd",
      ]);
      const reqShot = buildDiffRequest(parsedShot);
      assert.equal(reqShot.method, "diff");
      assert.equal(reqShot.action, "screenshot");
      assert.equal(reqShot.baseline, path.resolve(basePath));
      assert.equal(reqShot.threshold, 0.05);
      assert.equal(reqShot.ref, "12");
      assert.equal(reqShot.tabId, "abcd");

      const parsedUrl = parseArgs([
        "node",
        "bb-browser",
        "diff",
        "url",
        "https://a.example",
        "https://b.example",
        "--screenshot",
        "--full",
        "--threshold",
        "0.02",
      ]);
      const reqUrl = buildDiffRequest(parsedUrl);
      assert.equal(reqUrl.method, "diff");
      assert.equal(reqUrl.action, "url");
      assert.equal(reqUrl.url1, "https://a.example");
      assert.equal(reqUrl.url2, "https://b.example");
      assert.equal(reqUrl.screenshot, true);
      assert.equal(reqUrl.fullPage, true);
      assert.equal(reqUrl.threshold, 0.02);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("writes diff PNG to --output and formats JSON and localized en/zh-CN text output", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bb-cli-diff-"));
    try {
      const basePath = path.join(tmp, "ref.png");
      const outPath = path.join(tmp, "diff.png");
      fs.writeFileSync(basePath, MINIMAL_PNG);

      let sentReq: Request | undefined;
      const send = async (req: Request): Promise<Response> => {
        sentReq = req;
        return {
          result: {
            changed: true,
            diffPixels: 12,
            totalPixels: 100,
            pixelChangeRatio: 0.12,
            width: 10,
            height: 10,
            tab: "abcd",
            dataUrl: MINIMAL_PNG_DATA_URL,
          },
        };
      };

      const jsonLogs = await withCapturedLogs(() =>
        diffCommand(["screenshot"], {
          baseline: basePath,
          output: outPath,
          threshold: "0.05",
          tabId: "abcd",
          json: true,
          send,
        }),
      );
      assert.equal(sentReq?.method, "diff");
      assert.equal(fs.existsSync(outPath), true);
      const parsed = JSON.parse(jsonLogs.join("\n"));
      assert.equal(parsed.result.changed, true);
      assert.equal(parsed.result.diffPixels, 12);
      assert.equal(parsed.result.totalPixels, 100);
      assert.equal(parsed.result.pixelChangeRatio, 0.12);
      assert.equal(parsed.result.diffPath, outPath);

      const enLogs = await withCapturedLogs(() =>
        diffCommand(["url", "https://a.example", "https://b.example"], {
          screenshot: true,
          output: outPath,
          locale: "en",
          send,
        }),
      );
      assert.match(enLogs[0], /Visual changes detected: 12\/100 pixels differ \(12\.00%\)/);

      const zhLogs = await withCapturedLogs(() =>
        diffCommand(["url", "https://a.example", "https://b.example"], {
          screenshot: true,
          output: outPath,
          locale: "zh-CN",
          send,
        }),
      );
      assert.match(zhLogs[0], /检测到视觉变化：12\/100 像素不同（12\.00%）/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
