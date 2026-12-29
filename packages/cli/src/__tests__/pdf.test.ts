/**
 * pdf command (#294): print options map to Page.printToPDF request fields,
 * numeric validation runs before the daemon is ensured, and the base64
 * response is written to a local file with the #320 JSON envelope.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Request, Response } from "@bb-browser/shared";
import { buildPdfRequest, pdfCommand, validatePdfOptions } from "../commands/pdf.js";
import { parseArgs } from "../parse-args.js";

const noEnsure = async (): Promise<void> => {};

const PDF_BYTES = Buffer.from("PDF_DATA").toString("base64");

function pdfResponse(tab = "ab12"): Response {
  return {
    result: {
      dataUrl: `data:application/pdf;base64,${PDF_BYTES}`,
      path: "pinix://browser/pdfs/out.pdf",
      format: "pdf",
      tab,
    },
  };
}

function withTempOutput<T>(run: (outputPath: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(path.join(tmpdir(), "bb-pdf-cli-"));
  return run(path.join(dir, "out.pdf")).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

describe("buildPdfRequest", () => {
  it("maps every print flag to the protocol fields and coerces numbers", () => {
    const parsed = parseArgs([
      "node",
      "bb-browser",
      "pdf",
      "out.pdf",
      "--landscape",
      "--print-background",
      "--header-footer",
      "--prefer-css-page-size",
      "--scale",
      "1.5",
      "--paper-width",
      "8.27",
      "--paper-height",
      "11.69",
      "--margin-top",
      "0.5",
      "--margin-bottom",
      "0.5",
      "--margin-left",
      "0.4",
      "--margin-right",
      "0.4",
      "--page-ranges",
      "1-2",
      "--tab",
      "ab12",
    ]);

    const request = buildPdfRequest(parsed, { defaultTabId: "ab12" });
    assert.deepEqual(request, {
      method: "pdf",
      includeBase64: true,
      landscape: true,
      printBackground: true,
      displayHeaderFooter: true,
      preferCSSPageSize: true,
      scale: 1.5,
      paperWidth: 8.27,
      paperHeight: 11.69,
      marginTop: 0.5,
      marginBottom: 0.5,
      marginLeft: 0.4,
      marginRight: 0.4,
      pageRanges: "1-2",
      tabId: "ab12",
    });
  });

  it("omits unset options and false booleans", () => {
    const parsed = parseArgs(["node", "bb-browser", "pdf", "--tab", "ab12"]);
    const request = buildPdfRequest(parsed, { defaultTabId: "ab12" });
    assert.deepEqual(request, {
      method: "pdf",
      includeBase64: true,
      tabId: "ab12",
    });
  });

  it("rejects non-positive scale/paper dimensions and negative margins", () => {
    assert.throws(() => validatePdfOptions({ scale: 0 }), /正数/);
    assert.throws(() => validatePdfOptions({ paperWidth: -1 }), /正数/);
    assert.throws(() => validatePdfOptions({ paperHeight: Number.NaN }), /正数/);
    assert.throws(() => validatePdfOptions({ marginTop: -0.1 }), /非负/);
    assert.throws(() => validatePdfOptions({ marginLeft: "x" }), /非负/);
  });

  it("allows zero margins and returns coerced numbers", () => {
    const nums = validatePdfOptions({
      marginTop: 0,
      marginBottom: "0",
      scale: "2",
    });
    assert.equal(nums.marginTop, 0);
    assert.equal(nums.marginBottom, 0);
    assert.equal(nums.scale, 2);
  });
});

describe("pdfCommand", () => {
  it("writes the decoded PDF and emits the standard JSON envelope", async () => {
    const requests: Request[] = [];
    const send = async (request: Request): Promise<Response> => {
      requests.push(request);
      return pdfResponse();
    };

    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));

    try {
      await withTempOutput(async (outputPath) => {
        await pdfCommand(outputPath, {
          tabId: "ab12",
          json: true,
          landscape: true,
          headerFooter: true,
          scale: 1.25,
          ensure: noEnsure,
          send,
        });

        assert.equal(existsSync(outputPath), true);
        const bytes = readFileSync(outputPath);
        assert.equal(bytes.toString("utf8"), "PDF_DATA");

        assert.equal(logs.length, 1);
        const parsed = JSON.parse(logs[0]) as { result: Record<string, unknown> };
        assert.deepEqual(parsed, {
          result: { pdfPath: outputPath, tab: "ab12" },
        });
      });
    } finally {
      console.log = originalLog;
    }

    assert.equal(requests[0].method, "pdf");
    assert.equal(requests[0].landscape, true);
    assert.equal(requests[0].displayHeaderFooter, true);
    assert.equal(requests[0].scale, 1.25);
  });

  it("does not write a file when the daemon returns no data URL", async () => {
    const send = async (): Promise<Response> => ({
      result: { path: "pinix://browser/pdfs/only-internal.pdf", tab: "ab12" },
    });

    await withTempOutput(async (outputPath) => {
      await assert.rejects(
        pdfCommand(outputPath, { tabId: "ab12", ensure: noEnsure, send }),
        /PDF generation returned no data/,
      );
      assert.equal(existsSync(outputPath), false);
    });
  });

  it("validates options before ensuring the daemon or sending", async () => {
    let ensured = 0;
    let sent = 0;
    const ensure = async (): Promise<void> => {
      ensured += 1;
    };
    const send = async (): Promise<Response> => {
      sent += 1;
      return pdfResponse();
    };

    await assert.rejects(
      pdfCommand(undefined, {
        tabId: "ab12",
        scale: 0,
        ensure,
        send,
      }),
      /正数/,
    );
    assert.equal(ensured, 0);
    assert.equal(sent, 0);
  });
});
