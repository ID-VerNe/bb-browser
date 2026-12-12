/**
 * Windows managed Chrome (#88): platform keys, binary naming and the
 * dependency-free zip extraction that replaced `execSync('unzip ...')`.
 *
 * The host is pinned everywhere — `detectPlatform()` takes the platform/arch,
 * and extraction runs against zips built in the test — so none of this depends
 * on the machine it runs on.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { strToU8, zipSync } from "fflate";

import {
  chromeBinaryName,
  detectPlatform,
  extractZip,
  pickChromeBinary,
  resolveZipEntry,
} from "../chrome.js";

describe("detectPlatform", () => {
  it("maps win32/x64 to win64", () => {
    assert.equal(detectPlatform("win32", "x64"), "win64");
  });

  it("stays null for win32/arm64 — Chrome for Testing ships no win-arm64", () => {
    assert.equal(detectPlatform("win32", "arm64"), null);
  });

  it("keeps the existing darwin and linux mappings", () => {
    assert.equal(detectPlatform("darwin", "arm64"), "mac-arm64");
    assert.equal(detectPlatform("darwin", "x64"), "mac-x64");
    assert.equal(detectPlatform("linux", "x64"), "linux64");
    assert.equal(detectPlatform("linux", "arm64"), "linux-arm64");
  });

  it("returns null for anything else", () => {
    assert.equal(detectPlatform("freebsd", "x64"), null);
  });
});

describe("chromeBinaryName", () => {
  it("uses chrome.exe on win64", () => {
    assert.equal(chromeBinaryName("win64"), "chrome.exe");
  });

  it("keeps the bare name on linux and the app bundle on macOS", () => {
    assert.equal(chromeBinaryName("linux64"), "chrome");
    assert.equal(chromeBinaryName("linux-arm64"), "chrome");
    assert.equal(
      chromeBinaryName("mac-arm64"),
      "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    );
  });
});

describe("pickChromeBinary", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "bb-chrome-pick-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("finds the nested chrome.exe the win64 zip ships", () => {
    // The regression: looking for a literal `chrome` never matched this.
    mkdirSync(path.join(dir, "chrome-win64", "locales"), { recursive: true });
    const binary = path.join(dir, "chrome-win64", "chrome.exe");
    writeFileSync(binary, "MZ");

    assert.equal(pickChromeBinary(dir, "win64"), binary);
  });

  it("finds the bare chrome on linux", () => {
    mkdirSync(path.join(dir, "chrome-linux64"), { recursive: true });
    const binary = path.join(dir, "chrome-linux64", "chrome");
    writeFileSync(binary, "ELF");

    assert.equal(pickChromeBinary(dir, "linux64"), binary);
  });

  it("returns null when the zip has no binary", () => {
    mkdirSync(path.join(dir, "chrome-win64"), { recursive: true });
    writeFileSync(path.join(dir, "chrome-win64", "chrome.dll"), "dll");

    assert.equal(pickChromeBinary(dir, "win64"), null);
  });
});

describe("resolveZipEntry", () => {
  it("keeps normal entries inside the destination", () => {
    const root = path.resolve("dest");
    assert.equal(
      resolveZipEntry("dest", "chrome-win64/chrome.exe"),
      path.join(root, "chrome-win64", "chrome.exe"),
    );
  });

  it("rejects parent-directory escapes and absolute names", () => {
    assert.throws(() => resolveZipEntry("dest", "../escape.txt"), /outside/);
    assert.throws(() => resolveZipEntry("dest", "chrome-win64/../../escape.txt"), /outside/);
    assert.throws(() => resolveZipEntry("dest", "/abs.txt"), /outside/);
    assert.throws(() => resolveZipEntry("dest", "..\\escape.txt"), /outside/);
  });
});

describe("extractZip", () => {
  let dir: string;
  let zipPath: string;
  let outDir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "bb-chrome-zip-"));
    zipPath = path.join(dir, "chrome.zip");
    outDir = path.join(dir, "out");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("extracts nested deflate entries and empty files", () => {
    writeFileSync(
      zipPath,
      zipSync({
        "chrome-win64/chrome.exe": strToU8("MZ fake binary"),
        "chrome-win64/resources/locales/en-US.pak": strToU8("locale payload"),
        "chrome-win64/empty.txt": new Uint8Array(0),
      }),
    );

    extractZip(zipPath, outDir);

    assert.equal(
      readFileSync(path.join(outDir, "chrome-win64", "chrome.exe"), "utf8"),
      "MZ fake binary",
    );
    assert.equal(
      readFileSync(path.join(outDir, "chrome-win64", "resources", "locales", "en-US.pak"), "utf8"),
      "locale payload",
    );
    assert.equal(readFileSync(path.join(outDir, "chrome-win64", "empty.txt")).length, 0);
  });

  it("extracts stored (uncompressed) entries", () => {
    // Pass-through decoding hands back the very buffer we pushed; this guards
    // against reusing it for the next read.
    writeFileSync(zipPath, zipSync({ "a/stored.bin": strToU8("stored payload") }, { level: 0 }));

    extractZip(zipPath, outDir);

    assert.equal(readFileSync(path.join(outDir, "a", "stored.bin"), "utf8"), "stored payload");
  });

  it("streams entries larger than one read chunk without corrupting them", () => {
    const big = Buffer.alloc(3 * 1024 * 1024, 7);
    writeFileSync(zipPath, zipSync({ "chrome-win64/chrome.dll": new Uint8Array(big) }));

    extractZip(zipPath, outDir);

    assert.ok(readFileSync(path.join(outDir, "chrome-win64", "chrome.dll")).equals(big));
  });

  it("refuses a zip-slip entry and writes nothing outside the destination", () => {
    writeFileSync(zipPath, zipSync({ "../escape.txt": strToU8("pwned") }));

    assert.throws(() => extractZip(zipPath, outDir), /outside/);
    assert.equal(existsSync(path.join(dir, "escape.txt")), false);
  });
});
