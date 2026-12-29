import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Request, Response } from "@bb-browser/shared";
import { parseArgs } from "../parse-args.js";
import { buildResizeRequest, resizeCommand } from "../commands/resize.js";
import { buildEmulateRequest, emulateCommand } from "../commands/emulate.js";
import { CliUsageError } from "../cli-errors.js";
import { createParsedArgs } from "../request-builder-utils.js";

function parsed(tokens: string[]) {
  return parseArgs(["node", "bb-browser", ...tokens]);
}

describe("resize CLI request builder", () => {
  it("builds a metrics request with defaults and tab id", () => {
    const req = buildResizeRequest(
      parsed(["resize", "390", "844", "--tab", "abcd"]),
    );
    assert.deepEqual(req, {
      method: "resize",
      width: 390,
      height: 844,
      tabId: "abcd",
    });
  });

  it("parses fractional --scale and --mobile", () => {
    const req = buildResizeRequest(
      parsed(["resize", "412", "915", "--scale", "2.625", "--mobile", "--tab", "t1"]),
    );
    assert.equal(req.deviceScaleFactor, 2.625);
    assert.equal(req.mobile, true);
    assert.equal(req.tabId, "t1");
  });

  it("rejects missing/non-positive dimensions and bad scale before sending", () => {
    // Positional dimensions are validated by the builder (CliUsageError);
    // value-flag parsers (--scale) throw at argv parse time as plain Errors,
    // matching the existing --nth behavior.
    for (const tokens of [
      ["resize", "390"],
      ["resize", "0", "844"],
      ["resize", "390", "844", "--scale", "0"],
      ["resize", "390", "844", "--scale", "abc"],
    ]) {
      assert.throws(
        () => buildResizeRequest(parsed(tokens)),
        /width|height|scale|用法/i,
        `expected a validation error for ${tokens.join(" ")}`,
      );
    }

    // Builder-level defensive validation (options bypass the argv parser).
    assert.throws(
      () =>
        buildResizeRequest(
          createParsedArgs("resize", ["390", "844"], { scale: 0 }),
        ),
      CliUsageError,
    );
  });

  it("invokes the injected send seam and returns the viewport", async () => {
    const sent: Request[] = [];
    const response: Response = {
      result: {
        tab: "abcd",
        viewport: { width: 390, height: 844, deviceScaleFactor: 2, mobile: true },
      },
    };
    await resizeCommand("390", "844", {
      tabId: "abcd",
      scale: 2,
      mobile: true,
      ensure: async () => {},
      send: async (req) => {
        sent.push(req);
        return response;
      },
    });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].method, "resize");
    assert.equal(sent[0].deviceScaleFactor, 2);
  });
});

describe("emulate CLI request builder", () => {
  it("builds a device/media request and merges flags", () => {
    const req = buildEmulateRequest(
      parsed([
        "emulate",
        "--device", "iPhone 15",
        "--color-scheme", "dark",
        "--reduced-motion", "reduce",
        "--media", "print",
        "--mobile",
        "--scale", "3",
        "--tab", "t1",
      ]),
    );
    assert.equal(req.method, "emulate");
    assert.equal(req.device, "iPhone 15");
    assert.equal(req.colorScheme, "dark");
    assert.equal(req.reducedMotion, "reduce");
    assert.equal(req.media, "print");
    assert.equal(req.mobile, true);
    assert.equal(req.deviceScaleFactor, 3);
    assert.equal(req.tabId, "t1");
  });

  it("builds a reset request", () => {
    const req = buildEmulateRequest(parsed(["emulate", "--reset", "--tab", "t1"]));
    assert.deepEqual(req, { method: "emulate", reset: true, tabId: "t1" });
  });

  it("rejects reset combined with other options and an empty emulate", () => {
    assert.throws(
      () => buildEmulateRequest(parsed(["emulate", "--reset", "--mobile"])),
      /不能与其他 emulate 选项/,
    );
    assert.throws(
      () => buildEmulateRequest(parsed(["emulate"])),
      /缺少模拟选项/,
    );
  });

  it("rejects invalid enum values and non-positive scale", () => {
    assert.throws(
      () => buildEmulateRequest(parsed(["emulate", "--color-scheme", "neon"])),
      /color-scheme/,
    );
    assert.throws(
      () => buildEmulateRequest(parsed(["emulate", "--reduced-motion", "fast"])),
      /reduced-motion/,
    );
    assert.throws(
      () => buildEmulateRequest(parsed(["emulate", "--media", "braille"])),
      /--media/,
    );
    assert.throws(
      () => buildEmulateRequest(parsed(["emulate", "--mobile", "--scale", "-1"])),
      /--scale/,
    );
  });

  it("sends a reset command through the seam", async () => {
    const sent: Request[] = [];
    await emulateCommand({
      tabId: "abcd",
      reset: true,
      ensure: async () => {},
      send: async (req) => {
        sent.push(req);
        return { result: { tab: "abcd", emulation: { reset: true } } };
      },
    });
    assert.deepEqual(sent[0], { method: "emulate", reset: true, tabId: "abcd" });
  });

  it("accepts createParsedArgs flags without a real argv", () => {
    const req = buildEmulateRequest(
      createParsedArgs("emulate", [], { colorScheme: "dark" }),
    );
    assert.equal(req.colorScheme, "dark");
  });
});
