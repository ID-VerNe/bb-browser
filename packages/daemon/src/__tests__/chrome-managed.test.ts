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
import { execSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { strToU8, zipSync } from "fflate";

import {
  chromeBinaryName,
  createChromeManager,
  detectPlatform,
  extractChromeZip,
  extractZip,
  moveIntoPlace,
  pickChromeBinary,
  resolveZipEntry,
} from "../chrome.js";

// --- hand-built zips -------------------------------------------------------
// `zipSync` from fflate cannot write Unix external attributes, and without a
// `0120777` / `0100755` mode in the central directory there is no way to prove
// what `extractZip` does with a symlink or an exec bit. So the fence-post
// formats are assembled here: stored entries only, no data descriptor.

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of data) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Build a zip whose central directory carries real Unix modes.
 *
 * `mode` is the full `st_mode` — `0o120777` for a symlink whose "content" is
 * the target path, `0o100755` for an executable.
 */
function zipWithUnixAttrs(
  entries: Array<{ name: string; data: Uint8Array; mode: number }>,
): Buffer {
  const parts: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  const dosDate = 0x21; // 1980-01-01, the earliest representable day

  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const crc = crc32(entry.data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(0, 8); // method: stored
    local.writeUInt16LE(0, 10); // time
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(entry.data.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28); // extra
    parts.push(local, name, Buffer.from(entry.data));

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4); // made by Unix 3.0: attrs are a mode
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(entry.data.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE((entry.mode << 16) >>> 0, 38); // external attrs
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + entry.data.length;
  }

  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, eocd]);
}

/** `unzip` is absent on Windows, so the POSIX contrast test skips there. */
function hasHostUnzip(): boolean {
  try {
    execSync("unzip -v", { stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Why the POSIX mode assertions cannot run: NTFS has no exec bit, so `stat`
 * reports 0666 for every file even when `unzip` did try to restore 0755. The
 * test still runs on the Linux CI runner, which is where it can mean anything.
 */
function unzipContrastSkipReason(): string | false {
  if (process.platform === "win32") return "POSIX modes are unobservable on Windows";
  return hasHostUnzip() ? false : "host has no `unzip`";
}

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

  it("keeps names that merely start with two dots", () => {
    // `..foo` never leaves the destination, so the `..` guard must not eat it.
    const root = path.resolve("dest");
    assert.equal(resolveZipEntry("dest", "..foo"), path.join(root, "..foo"));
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

  it("extracts nested deflate entries and empty files", async () => {
    writeFileSync(
      zipPath,
      zipSync({
        "chrome-win64/chrome.exe": strToU8("MZ fake binary"),
        "chrome-win64/resources/locales/en-US.pak": strToU8("locale payload"),
        "chrome-win64/empty.txt": new Uint8Array(0),
      }),
    );

    await extractZip(zipPath, outDir);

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

  it("extracts stored (uncompressed) entries that span several reads", async () => {
    // Pass-through decoding hands back a *view* of the very chunk we pushed, so
    // the caller must not hand it the buffer it reuses for the next read. The
    // entry has to cross the read buffer for that aliasing to bite.
    const payload = Buffer.alloc(1.5 * 1024 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
    writeFileSync(zipPath, zipSync({ "a/stored.bin": new Uint8Array(payload) }, { level: 0 }));

    await extractZip(zipPath, outDir);

    assert.ok(readFileSync(path.join(outDir, "a", "stored.bin")).equals(payload));
  });

  it("streams entries larger than one read chunk without corrupting them", async () => {
    const big = Buffer.alloc(3 * 1024 * 1024, 7);
    writeFileSync(zipPath, zipSync({ "chrome-win64/chrome.dll": new Uint8Array(big) }));

    await extractZip(zipPath, outDir);

    assert.ok(readFileSync(path.join(outDir, "chrome-win64", "chrome.dll")).equals(big));
  });

  it("yields to the event loop so timers fire during multi-chunk extraction", async () => {
    const payload = Buffer.alloc(4 * 1024 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 13) & 0xff;
    writeFileSync(zipPath, zipSync({ "chrome-win64/payload.bin": new Uint8Array(payload) }, { level: 0 }));

    let ticksDuringExtract = 0;
    const interval = setInterval(() => {
      ticksDuringExtract += 1;
    }, 1);

    try {
      await extractZip(zipPath, outDir);
    } finally {
      clearInterval(interval);
    }

    assert.ok(ticksDuringExtract >= 1, `expected timer ticks during async extraction, got ${ticksDuringExtract}`);
    assert.ok(readFileSync(path.join(outDir, "chrome-win64", "payload.bin")).equals(payload));
  });

  it("refuses a zip-slip entry and writes nothing outside the destination", async () => {
    writeFileSync(zipPath, zipSync({ "../escape.txt": strToU8("pwned") }));

    await assert.rejects(() => extractZip(zipPath, outDir), /outside/);
    assert.equal(existsSync(path.join(dir, "escape.txt")), false);
  });

  it("refuses an absolute entry name too", async () => {
    // fflate hands out the raw name, so `/abs.txt` ("/"-rooted) must not be
    // resolved as if it were inside the destination.
    writeFileSync(zipPath, zipSync({ "/abs.txt": strToU8("pwned") }));

    await assert.rejects(() => extractZip(zipPath, outDir), /outside/);
    assert.equal(existsSync("/abs.txt"), false);
  });

  it("rejects bytes that are not a zip at all", async () => {
    // `Unzip` scans for local file headers and never reads the central
    // directory, so garbage yields zero entries and no error of its own. That
    // must still surface as a failed extraction, not an empty tree.
    writeFileSync(zipPath, "this is not a zip file");

    await assert.rejects(() => extractZip(zipPath, outDir), /no zip entries found/);
  });

  it("flattens symlinks and exec bits — the reason this is win64-only", async () => {
    // Tripwire for the #88 review finding: fflate's streaming `Unzip` reads
    // local file headers only, so the central directory's external attributes
    // never reach it. A macOS bundle extracted this way still *looks* installed
    // but is rejected by dyld, and `ensureBinary()` never heals it. If fflate
    // ever starts restoring modes, this test fails and `extractChromeZip`'s
    // POSIX branch can be revisited.
    writeFileSync(
      zipPath,
      zipWithUnixAttrs([
        {
          name: "Google Chrome for Testing.app/Contents/Frameworks/F.framework/Versions/Current",
          data: strToU8("A"),
          mode: 0o120777, // symlink -> "A"
        },
        {
          name: "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
          data: strToU8("MZ"),
          mode: 0o100755, // executable
        },
      ]),
    );

    await extractZip(zipPath, outDir);

    const link = path.join(
      outDir,
      "Google Chrome for Testing.app/Contents/Frameworks/F.framework/Versions/Current",
    );
    assert.equal(lstatSync(link).isSymbolicLink(), false, "symlink became a regular file");
    assert.equal(readFileSync(link, "utf8"), "A", "and now holds its target path as content");

    const binary = path.join(
      outDir,
      "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    );
    assert.equal(statSync(binary).mode & 0o111, 0, "exec bits are gone");
  });
});

describe("extractChromeZip", () => {
  let dir: string;
  let zipPath: string;
  let outDir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "bb-chrome-route-"));
    zipPath = path.join(dir, "chrome.zip");
    outDir = path.join(dir, "out");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("sends win64 through the in-process inflate", async () => {
    const calls: string[] = [];

    await extractChromeZip("chrome.zip", "out", "win64", {
      fflate: () => { calls.push("fflate"); },
      hostUnzip: () => { calls.push("host-unzip"); },
    });

    assert.deepEqual(calls, ["fflate"]);
  });

  it("sends every POSIX platform through the host unzip", async () => {
    // The #88 review blocking: fflate drops symlinks and exec bits, which
    // silently breaks a macOS install. Routing is what prevents that, so it is
    // asserted per platform rather than once.
    for (const platform of ["mac-arm64", "mac-x64", "linux64", "linux-arm64"] as const) {
      const calls: string[] = [];

      await extractChromeZip("chrome.zip", "out", platform, {
        fflate: () => { calls.push("fflate"); },
        hostUnzip: () => { calls.push("host-unzip"); },
      });

      assert.deepEqual(calls, ["host-unzip"], platform);
    }
  });

  it("inflates for real when no extractor is injected", async () => {
    writeFileSync(zipPath, zipSync({ "chrome-win64/chrome.exe": strToU8("MZ") }));

    await extractChromeZip(zipPath, outDir, "win64");

    assert.equal(
      readFileSync(path.join(outDir, "chrome-win64", "chrome.exe"), "utf8"),
      "MZ",
    );
  });

  it(
    "restores symlinks and exec bits via the host unzip",
    { skip: unzipContrastSkipReason() },
    async () => {
      // The other half of the contrast above: prove the POSIX path actually
      // preserves what fflate flattens.
      writeFileSync(
        zipPath,
        zipWithUnixAttrs([
          { name: "bundle/Versions/A/chrome", data: strToU8("MZ"), mode: 0o100755 },
          { name: "bundle/Versions/Current", data: strToU8("A"), mode: 0o120777 },
        ]),
      );

      await extractChromeZip(zipPath, outDir, "linux64");

      const link = path.join(outDir, "bundle", "Versions", "Current");
      assert.equal(lstatSync(link).isSymbolicLink(), true, "symlink restored");
      assert.equal(readlinkSync(link), "A");
      // Reading *through* the link is the dyld scenario.
      assert.equal(readFileSync(path.join(link, "chrome"), "utf8"), "MZ");

      const binary = path.join(outDir, "bundle", "Versions", "A", "chrome");
      assert.equal(statSync(binary).mode & 0o777, 0o755, "exec bits restored");
    },
  );
});

describe("moveIntoPlace", () => {
  let dir: string;
  let from: string;
  let to: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "bb-chrome-move-"));
    from = path.join(dir, "chrome-win64.extract", "chrome-win64");
    to = path.join(dir, "chrome-win64");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** An errno-shaped error, the way libuv reports a locked directory. */
  function errnoError(code: string): NodeJS.ErrnoException {
    return Object.assign(new Error(`${code}: operation failed, rename`), { code });
  }

  it("retries once after a transient lock and succeeds", async () => {
    const attempts: string[] = [];
    const transient = errnoError("EPERM");

    await moveIntoPlace(from, to, {
      retryDelayMs: 0,
      rename: (a, b) => {
        attempts.push(`${a} -> ${b}`);
        if (attempts.length === 1) throw transient;
      },
    });

    assert.equal(attempts.length, 2, "one failure + one retry");
  });

  it("reports both errnos, both paths and keeps the cause when the retry fails too", async () => {
    const first = errnoError("EPERM");
    const second = errnoError("EBUSY");
    let attempts = 0;

    await assert.rejects(
      moveIntoPlace(from, to, {
        retryDelayMs: 0,
        rename: () => {
          attempts += 1;
          throw attempts === 1 ? first : second;
        },
      }),
      (error: Error & { cause?: unknown }) => {
        // The #91 regression: only the first code survived, and `from` was lost.
        assert.match(error.message, /first attempt failed with EPERM, retry with EBUSY/);
        assert.ok(error.message.includes(from), "source path is named");
        assert.ok(error.message.includes(to), "target path is named");
        assert.equal(error.cause, second, "underlying error is preserved");
        return true;
      },
    );
    assert.equal(attempts, 2);
  });

  it("does not retry a permanent failure", async () => {
    const permanent = errnoError("EXDEV");
    let attempts = 0;

    await assert.rejects(
      moveIntoPlace(from, to, {
        retryDelayMs: 0,
        rename: () => {
          attempts += 1;
          throw permanent;
        },
      }),
      (error: Error) => error === permanent,
    );
    assert.equal(attempts, 1, "EXDEV is not a lock — retrying would just waste 250ms");
  });

  it("moves a real directory with the default rename", async () => {
    mkdirSync(from, { recursive: true });

    await moveIntoPlace(from, to, { retryDelayMs: 0 });

    assert.equal(existsSync(to), true);
    assert.equal(existsSync(from), false);
  });

  it("says so when the target cannot be cleared — the retry never ran", async () => {
    // The #91 follow-up: folding `rm` and the retry into one catch reported
    // "retry with EPERM" even when the retry had not been attempted at all.
    let attempts = 0;
    const blocked = errnoError("EPERM");

    await assert.rejects(
      moveIntoPlace(from, to, {
        retryDelayMs: 0,
        rename: () => {
          attempts += 1;
          throw blocked;
        },
        clear: () => {
          throw blocked;
        },
      }),
      /never retried/,
    );
    assert.equal(attempts, 1, "the retry rename must not have been attempted");
  });

  it("clears an existing target through the default `clear` before retrying", async () => {
    // Exercises the real `clear` (not the injected one): a previous partial
    // install left `to` behind, and rename cannot overwrite a non-empty dir.
    mkdirSync(to, { recursive: true });
    writeFileSync(path.join(to, "stale.txt"), "old");
    mkdirSync(from, { recursive: true });
    writeFileSync(path.join(from, "chrome.exe"), "MZ");

    let attempts = 0;
    await moveIntoPlace(from, to, {
      retryDelayMs: 0,
      rename: (a, b) => {
        attempts += 1;
        if (attempts === 1) throw errnoError("EPERM");
        renameSync(a, b); // the real one, now that `clear` has emptied the target
      },
    });

    assert.equal(attempts, 2);
    assert.equal(readFileSync(path.join(to, "chrome.exe"), "utf8"), "MZ");
    assert.equal(existsSync(path.join(to, "stale.txt")), false, "the default clear ran");
  });

  it("falls back to `unknown` when the retry error carries no errno", async () => {
    let attempts = 0;

    await assert.rejects(
      moveIntoPlace(from, to, {
        retryDelayMs: 0,
        clear: () => {},
        rename: () => {
          attempts += 1;
          if (attempts === 1) throw errnoError("EPERM");
          throw new Error("rename blew up without a code");
        },
      }),
      /first attempt failed with EPERM, retry with unknown/,
    );
  });
});

describe("createChromeManager().launch", () => {
  let dir: string;
  let portFile: string;
  let savedPortFile: Buffer | null;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "bb-chrome-launch-"));
    portFile = path.join(
      process.env.BB_BROWSER_HOME || path.join(os.homedir(), ".bb-browser"),
      "browser",
      "cdp-port",
    );
    savedPortFile = existsSync(portFile) ? readFileSync(portFile) : null;
  });

  afterEach(() => {
    if (savedPortFile !== null) {
      writeFileSync(portFile, savedPortFile);
    } else if (existsSync(portFile)) {
      rmSync(portFile, { force: true });
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it(
    "ignores stdout so writing more than 128 KiB does not block the child process",
    { skip: process.platform === "win32" ? "POSIX script fixture" : false },
    async () => {
      const fakeChrome = path.join(dir, "fake-chrome");
      const escapedNode = process.execPath.replace(/'/g, "'\\''");
      writeFileSync(
        fakeChrome,
        `#!/bin/sh\nexec '${escapedNode}' -e 'process.stdout.write("x".repeat(256 * 1024));'\n`,
      );
      chmodSync(fakeChrome, 0o755);

      const manager = createChromeManager({ findSystemChrome: () => fakeChrome });
      const child = manager.launch(9222, { userDataDir: path.join(dir, "profile") });

      try {
        assert.equal(child.stdout, null, "managed Chrome stdout must be ignored");

        const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
          (resolve, reject) => {
            const timer = setTimeout(() => {
              child.kill("SIGKILL");
              reject(new Error("managed Chrome child blocked on stdout write"));
            }, 5000);
            child.once("error", (err) => {
              clearTimeout(timer);
              reject(err);
            });
            child.once("exit", (code, signal) => {
              clearTimeout(timer);
              resolve({ code, signal });
            });
          },
        );

        assert.deepEqual(result, { code: 0, signal: null });
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }
    },
  );
});
