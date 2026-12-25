import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Request, Response } from "@bb-browser/shared";
import { pdfCommand } from "../commands/pdf.js";

const noEnsure = async () => {};

function pdfResponse(): Response {
  return {
    result: {
      dataUrl: "data:application/pdf;base64,JVBERi0xLjQ=",
      data: "JVBERi0xLjQ=",
      path: "pinix://browser/pdfs/test.pdf",
    },
  };
}

function withTempOutput<T>(run: (outputPath: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(path.join(tmpdir(), "bb-pdf-cli-"));
  return run(path.join(dir, "out.pdf")).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

describe("pdf command", () => {
  it("sends pdf request with includeBase64 and writes decoded PDF bytes", async () => {
    const requests: Request[] = [];
    const send = async (request: Request): Promise<Response> => {
      requests.push(request);
      return pdfResponse();
    };

    await withTempOutput(async (outputPath) => {
      await pdfCommand(outputPath, { tabId: "ab12", json: true, ensure: noEnsure, send });
      assert.equal(readFileSync(outputPath, "utf8"), "%PDF-1.4");
    });

    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, "pdf");
    assert.equal(requests[0].tabId, "ab12");
    assert.equal(requests[0].includeBase64, true);
  });

  it("writes to a default .pdf temp path when outputPath is omitted", async () => {
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    let savedPath: string | undefined;
    try {
      await pdfCommand(undefined, {
        tabId: "ab12",
        json: true,
        ensure: noEnsure,
        send: async () => pdfResponse(),
      });
      const parsed = JSON.parse(logs[0] ?? "{}") as { path?: string; pinixPath?: string };
      savedPath = parsed.path;
      assert.ok(savedPath?.endsWith(".pdf"), `expected .pdf default path, got ${savedPath}`);
      assert.equal(parsed.pinixPath, "pinix://browser/pdfs/test.pdf");
      assert.equal(readFileSync(savedPath!, "utf8"), "%PDF-1.4");
    } finally {
      console.log = origLog;
      if (savedPath && existsSync(savedPath)) rmSync(savedPath, { force: true });
    }
  });

  it("rejects invalid timeout before ensuring the daemon", async () => {
    let ensured = 0;
    const ensure = async () => {
      ensured += 1;
    };
    const requests: Request[] = [];
    const send = async (request: Request): Promise<Response> => {
      requests.push(request);
      return pdfResponse();
    };

    await assert.rejects(
      pdfCommand(undefined, { tabId: "ab12", timeoutMs: 0, ensure, send }),
      /--timeout must be a positive number/,
    );
    await assert.rejects(
      pdfCommand(undefined, { tabId: "ab12", timeoutMs: 3_000_000_000, ensure, send }),
      /--timeout must be at most 2147483647ms/,
    );
    assert.equal(ensured, 0);
    assert.deepEqual(requests, []);
  });

  it("waits for --wait-for before exporting PDF", async () => {
    const requests: Request[] = [];
    let evalIndex = 0;
    const send = async (request: Request): Promise<Response> => {
      requests.push(request);
      if (request.method === "eval") {
        const results = [false, true];
        return { result: { result: results[Math.min(evalIndex++, results.length - 1)] } };
      }
      return pdfResponse();
    };

    await withTempOutput(async (outputPath) => {
      await pdfCommand(outputPath, {
        tabId: "ab12",
        json: true,
        waitFor: "document.readyState === 'complete'",
        timeoutMs: 2000,
        ensure: noEnsure,
        send,
      });
    });

    assert.deepEqual(
      requests.map((r) => r.method),
      ["eval", "eval", "pdf"],
    );
  });
});
