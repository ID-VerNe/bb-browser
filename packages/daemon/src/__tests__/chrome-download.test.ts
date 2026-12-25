/**
 * `downloadAndExtractChrome()` end to end, with the network stubbed out (#88).
 *
 * The parts that only break on the real thing — a nested `chrome-win64/`
 * directory, `pickChromeBinary()` finding `chrome.exe`, the rename into
 * `browser/chrome-win64/`, the version file — are invisible to unit tests of
 * `extractZip()` alone. This drives the whole install against a zip built here,
 * so it runs on any host and needs no 192 MB download.
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { strToU8, zipSync } from "fflate";

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

// `BROWSER_DIR` is a module constant, so the home has to be in place *before*
// chrome.ts loads — hence the dynamic import below rather than a static one.
const home = mkdtempSync(path.join(os.tmpdir(), "bb-chrome-download-"));
process.env.BB_BROWSER_HOME = home;

const { CHROME_VERSION, downloadAndExtractChrome } = await import("../chrome.js");

const browserDir = path.join(home, "browser");
const targetDir = path.join(browserDir, "chrome-win64");
const zipPath = path.join(browserDir, "chrome-win64.zip");

/** Serve `body` for every fetch, the way a successful CDN response looks. */
async function withStubbedFetch<T>(body: Uint8Array, run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(body)) as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

describe("downloadAndExtractChrome", () => {
  before(() => {
    rmSync(browserDir, { recursive: true, force: true });
  });

  after(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("downloads, extracts and lands the win64 binary where chromePath expects it", async () => {
    const zip = zipSync({
      "chrome-win64/chrome.exe": strToU8("MZ fake binary"),
      "chrome-win64/chrome.dll": strToU8("dll"),
      "chrome-win64/locales/en-US.pak": strToU8("locale payload"),
    });

    const binary = await withStubbedFetch(zip, () =>
      downloadAndExtractChrome("win64", { expectedSha256: sha256Hex(zip) }),
    );

    // The path the rest of the daemon looks for — not just "a file exists".
    assert.equal(binary, path.join(targetDir, "chrome.exe"));
    assert.equal(readFileSync(binary, "utf8"), "MZ fake binary");
    // The rename moved the whole sibling tree, not only the binary.
    assert.equal(
      readFileSync(path.join(targetDir, "locales", "en-US.pak"), "utf8"),
      "locale payload",
    );
    // Version comes from the module, so bumping it does not turn this red (#90);
    // the shape assertion still catches a mangled/empty version file.
    const version = readFileSync(path.join(browserDir, "version"), "utf8").trim();
    assert.equal(version, CHROME_VERSION);
    assert.match(version, /^\d+\.\d+\.\d+\.\d+$/);
    // Neither the zip nor the scratch dir survive a successful install.
    assert.equal(existsSync(zipPath), false);
    assert.equal(existsSync(targetDir + ".extract"), false);
  });

  it("fails loudly and leaves no half-installed tree when the zip has no binary", async () => {
    rmSync(targetDir, { recursive: true, force: true });
    rmSync(path.join(browserDir, "version"), { force: true });
    const zip = zipSync({ "chrome-win64/chrome.dll": strToU8("dll") });

    await assert.rejects(
      withStubbedFetch(zip, () =>
        downloadAndExtractChrome("win64", { expectedSha256: sha256Hex(zip) }),
      ),
      /Chrome binary not found/,
    );

    // A half-installed directory would make `ensureBinary()` report success on
    // every later run, so the failure path must clean up.
    assert.equal(existsSync(targetDir), false);
    assert.equal(existsSync(targetDir + ".extract"), false);
    assert.equal(existsSync(path.join(browserDir, "version")), false);
    // The downloaded zip must not linger either (#92): a 192 MB leftover in
    // `browser/` reads as "already downloaded" during debugging.
    assert.equal(existsSync(zipPath), false);
  });

  it("reports a download failure instead of hanging when every source is down", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("offline");
    }) as typeof fetch;
    try {
      await assert.rejects(downloadAndExtractChrome("win64"), /Failed to download Chrome/);
      // Nothing was written, so there is nothing to leave behind.
      assert.equal(existsSync(zipPath), false);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("surfaces the extractor's message, naming the zip", async () => {
    // A truncated download is not a zip at all. `Unzip` scans for local file
    // headers rather than the central directory, so without the no-entries
    // guard this would quietly extract nothing and blame the binary.
    // Start from a clean slate so the assertions below can only pass because
    // *this* case cleaned up, not because an earlier one never wrote a zip.
    rmSync(zipPath, { force: true });
    const payload = strToU8("not a zip at all");
    const original = globalThis.fetch;
    globalThis.fetch = (async () => new Response(payload)) as typeof fetch;
    try {
      await assert.rejects(
        downloadAndExtractChrome("win64", { expectedSha256: sha256Hex(payload) }),
        /Failed to extract chrome-win64\.zip: no zip entries found/,
      );
      // The truncated zip is exactly the case #92 is about: it is written to
      // disk before extraction runs, so the failure path has to clean it.
      assert.equal(existsSync(zipPath), false);
      assert.equal(existsSync(targetDir + ".extract"), false);
    } finally {
      globalThis.fetch = original;
    }
  });
});
