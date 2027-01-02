/**
 * Chrome manager.
 *
 * Priority order for finding a Chrome binary:
 *   1. System-installed Chrome (Google Chrome, Chromium, Edge, Brave)
 *   2. Previously downloaded Chrome for Testing (full browser)
 *   3. Auto-download Chrome for Testing if nothing found
 *
 * Full Chrome (with --headless=new) is strongly preferred over
 * chrome-headless-shell because headless-shell lacks many browser APIs
 * (Bluetooth, USB, SharedWorker, etc.) that anti-bot systems check.
 *
 * Storage layout:
 *   ~/.bb-browser/
 *     browser/
 *       version          # e.g. "149.0.7827.22"
 *       cdp-port         # written after launch, e.g. "9222"
 *       chrome-<platform>/
 *         chrome | chrome.exe | Google Chrome for Testing   # the binary
 */

import { spawn, execFile, type ChildProcess } from "node:child_process";
import {
  existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, readdirSync, statSync,
  createWriteStream,
} from "node:fs";
import { mkdir, open, rename as renameAsync, rm, type FileHandle } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import path from "node:path";
import os from "node:os";
import { Unzip, UnzipInflate, UnzipPassThrough } from "fflate";
import { parseProxyConfig, resolveSystemBrowser, validateExecutablePath, whichOnPath } from "@bb-browser/shared";
import { verifyFileSha256 } from "./security.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

function getBrowserDir(): string {
  return path.join(
    process.env.BB_BROWSER_HOME || path.join(os.homedir(), ".bb-browser"),
    "browser",
  );
}

const BROWSER_DIR = getBrowserDir();

/** Exported so tests can assert the installed version without copying it (#90). */
export const CHROME_VERSION = "149.0.7827.22";

// Download sources — try Google CDN first, fallback to COS mirror.
const CHROME_CDN_BASE = "https://storage.googleapis.com/chrome-for-testing-public";
const CHROME_COS_BASE = "https://pinix-blobs-1251447449.cos.ap-beijing.myqcloud.com/releases/chrome";

const LOG_PREFIX = "[Chrome]";

// ---------------------------------------------------------------------------
// Platform detection
// ---------------------------------------------------------------------------

type Platform = "linux64" | "linux-arm64" | "mac-arm64" | "mac-x64" | "win64";

/**
 * Pinned SHA-256 digests for Chrome for Testing `CHROME_VERSION`.
 * Platforms without a published Chrome for Testing archive stay `null` and fail closed.
 */
export const CHROME_SHA256: Record<Platform, string | null> = {
  linux64: "69d3de016c1e6e0483fe0d78954b66f46fd4404cb5900978a28df22657071194",
  "linux-arm64": null,
  "mac-arm64": "276f3791c6f0e7424ffc2e357ef68bdd3740c63d19bbee2ec8fc0fac2c2efd00",
  "mac-x64": "b2549248aa991d55861240cddcb6e93fb5dc839e5338c6509b709eda014da1ae",
  win64: "fa4f64512453fdeae34a5e71560e0114eb65fdf6e4f4982c57863721ae770c15",
};

/**
 * Platform key used by Chrome for Testing.
 *
 * Parameterised so tests can pin the host: this is the switch that decides
 * whether Windows can ever download a browser (#88).
 * win32/arm64 stays null — Chrome for Testing publishes no win-arm64 build.
 */
export function detectPlatform(
  plat: NodeJS.Platform = os.platform(),
  arch: string = os.arch(),
): Platform | null {
  if (plat === "darwin") {
    return arch === "arm64" ? "mac-arm64" : "mac-x64";
  }
  if (plat === "linux") {
    return arch === "arm64" ? "linux-arm64" : "linux64";
  }
  if (plat === "win32") {
    return arch === "x64" ? "win64" : null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// System Chrome detection
// ---------------------------------------------------------------------------

// Candidate tables live in @bb-browser/shared so the CLI and the daemon cannot
// drift apart again (see #81: the daemon table had no win32 key at all).

export function findSystemChrome(): string | null {
  // Shared probe list with the CLI. Windows entries live here rather than in a
  // duplicate list, which is how win32 ended up with no candidates at all.
  // `browserProbes("win32")` holds no PATH probes, so no `which` is attempted.
  return resolveSystemBrowser(os.platform(), {
    exists: existsSync,
    which: (name) => whichOnPath(name, { timeoutMs: 3000, stderr: "devnull" }),
  });
}

/** Dedicated profile shared by CLI and daemon; never the user's everyday profile. */
export function defaultChromeUserDataDir(): string {
  return path.join(getBrowserDir(), "user-data");
}

/**
 * Find a dedicated bb-browser profile that belongs to the requested CDP port.
 * Both CLI and daemon now share `<BB_BROWSER_HOME || ~/.bb-browser>/browser/user-data`
 * and a `cdp-port` file; both the active home and `~/.bb-browser/browser` are checked.
 */
export function findManagedBrowserUserDataDir(port?: number): string | null {
  const legacyBrowserDir = path.join(os.homedir(), ".bb-browser", "browser");
  const browserDirs = [...new Set([getBrowserDir(), legacyBrowserDir])];

  for (const browserDir of browserDirs) {
    const userDataDir = path.join(browserDir, "user-data");
    if (!existsSync(userDataDir)) continue;

    if (port !== undefined) {
      let portMatches = false;
      const portFile = path.join(browserDir, "cdp-port");
      try {
        if (existsSync(portFile) && Number(readFileSync(portFile, "utf8").trim()) === port) {
          portMatches = true;
        }
      } catch {
        // Ignore an unreadable port file and fall through to DevToolsActivePort.
      }

      if (!portMatches) {
        const activePortFile = path.join(userDataDir, "DevToolsActivePort");
        try {
          const activePort = Number(readFileSync(activePortFile, "utf8").split(/\r?\n/)[0]?.trim());
          portMatches = activePort === port;
        } catch {
          // No active-port evidence.
        }
      }

      if (!portMatches) continue;
    }

    const hasProfilePrefs = existsSync(path.join(userDataDir, "Default", "Preferences"));
    const hasActivePort = existsSync(path.join(userDataDir, "DevToolsActivePort"));
    if (hasProfilePrefs || hasActivePort) return userDataDir;
  }

  return null;
}

// ---------------------------------------------------------------------------
// Managed Chrome for Testing paths
// ---------------------------------------------------------------------------

/** Binary name inside the Chrome for Testing zip. */
export function chromeBinaryName(platform: Platform): string {
  if (platform.startsWith("mac")) {
    return "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
  }
  if (platform === "win64") {
    return "chrome.exe";
  }
  return "chrome";
}

function chromeDir(platform: Platform): string {
  return path.join(BROWSER_DIR, `chrome-${platform}`);
}

function chromePath(platform: Platform): string {
  return path.join(chromeDir(platform), chromeBinaryName(platform));
}

/**
 * The error for a host Chrome for Testing has no build for — `win32`/`arm64`
 * today. Both the install and the launch path report it, so it lives here.
 */
function unsupportedPlatformError(): Error {
  return new Error(
    `No Chrome browser found for ${os.platform()}/${os.arch()}. ` +
    `Install Google Chrome or use --no-chrome.`,
  );
}

// ---------------------------------------------------------------------------
// Version management
// ---------------------------------------------------------------------------

function installedVersion(): string | null {
  try {
    return readFileSync(path.join(BROWSER_DIR, "version"), "utf8").trim();
  } catch {
    return null;
  }
}

function saveVersion(version: string): void {
  mkdirSync(BROWSER_DIR, { recursive: true });
  writeFileSync(path.join(BROWSER_DIR, "version"), version);
}

// ---------------------------------------------------------------------------
// Download
// ---------------------------------------------------------------------------

export function getDownloadUrls(platform: Platform): string[] {
  // Chrome for Testing zip name format
  const zipName = `chrome-${platform}.zip`;
  return [
    `${CHROME_CDN_BASE}/${CHROME_VERSION}/${platform}/${zipName}`,
    `${CHROME_COS_BASE}/${CHROME_VERSION}/${zipName}`,
  ];
}

async function tryFetch(url: string): Promise<Response | null> {
  try {
    const resp = await fetch(url, { signal: AbortSignal.timeout(30000) });
    if (resp.ok && resp.body) return resp;
  } catch {}
  return null;
}

/**
 * Exported for `chrome-download.test.ts`, which drives it with a stubbed
 * `fetch` and a throwaway `BB_BROWSER_HOME`: a real install is the only way to
 * prove the win64 zip (nested `chrome-win64/chrome.exe`) extracts and lands at
 * the expected path, and doing that through a whole daemon would require
 * hiding the host Chrome.
 */
export async function downloadAndExtractChrome(
  platform: Platform,
  options: { expectedSha256?: string } = {},
): Promise<string> {
  const expectedSha256 = options.expectedSha256 ?? CHROME_SHA256[platform];
  if (!expectedSha256) {
    throw new Error(
      `No pinned SHA-256 checksum configured for Chrome ${CHROME_VERSION} (${platform})`,
    );
  }

  const zipPath = path.join(BROWSER_DIR, `chrome-${platform}.zip`);
  const targetDir = chromeDir(platform);

  // Clean up previous
  await rm(targetDir, { recursive: true, force: true });
  await mkdir(BROWSER_DIR, { recursive: true });

  // Try download sources in order; verify SHA-256 before extraction.
  const urls = getDownloadUrls(platform);
  const extractDir = targetDir + ".extract";
  let verified = false;
  let lastError: unknown = null;

  try {
    for (const url of urls) {
      const host = new URL(url).host;
      console.error(`${LOG_PREFIX} Downloading Chrome ${CHROME_VERSION} (${platform}) from ${host}...`);
      const resp = await tryFetch(url);
      if (!resp || !resp.body) {
        console.error(`${LOG_PREFIX} Download failed, trying next source...`);
        continue;
      }

      try {
        await pipeline(resp.body, createWriteStream(zipPath));
        await verifyFileSha256(zipPath, expectedSha256);
        verified = true;
        break;
      } catch (err) {
        lastError = err;
        try {
          await rm(zipPath, { force: true });
        } catch {
          // Best-effort cleanup before trying the next source.
        }
        console.error(
          `${LOG_PREFIX} Source ${host} failed verification (${err instanceof Error ? err.message : String(err)}), trying next source...`,
        );
      }
    }

    if (!verified) {
      if (lastError instanceof Error) throw lastError;
      throw new Error(`Failed to download Chrome from any source`);
    }

    // Extract
    await rm(extractDir, { recursive: true, force: true });
    await mkdir(extractDir, { recursive: true });

    console.error(`${LOG_PREFIX} Extracting...`);
    try {
      await extractChromeZip(zipPath, extractDir, platform);
    } catch (error) {
      // Extractors already name the zip (and, on Windows, the failing entry).
      throw error instanceof Error
        ? error
        : new Error(`Failed to extract ${path.basename(zipPath)}: ${String(error)}`);
    }

    // Find the chrome binary inside extracted contents
    const binary = pickChromeBinary(extractDir, platform);

    if (!binary) {
      throw new Error(`Chrome binary not found in zip (${platform})`);
    }

    // For macOS .app bundles, move the entire top-level extracted dir.
    // For Linux, move the directory containing the binary.
    const binaryParent = platform.startsWith("mac")
      ? findAppBundleRoot(extractDir) ?? path.dirname(binary)
      : path.dirname(binary);

    await rm(targetDir, { recursive: true, force: true });
    await moveIntoPlace(binaryParent, targetDir);

    const finalPath = chromePath(platform);
    if (!existsSync(finalPath)) {
      throw new Error(`Binary not at expected path: ${finalPath}`);
    }
    // Windows ignores POSIX modes; a chmod failure there must not fail an
    // otherwise complete install.
    try {
      chmodSync(finalPath, 0o755);
    } catch (error) {
      if (os.platform() !== "win32") throw error;
    }

    saveVersion(CHROME_VERSION);
    console.error(`${LOG_PREFIX} Installed Chrome ${CHROME_VERSION}`);

    return finalPath;
  } finally {
    // Both leftovers are big and both mislead during debugging: the zip (192 MB,
    // `pipeline` writes it before anything else can fail — #92) and the scratch
    // tree (~400 MB, which `moveIntoPlace` leaves behind when a scanner holds it).
    // Cleaned independently, and never rethrown: a cleanup failure must not
    // replace the error that got us here.
    for (const leftover of [zipPath, extractDir]) {
      try {
        await rm(leftover, { recursive: true, force: true });
      } catch {
        // Best effort — the next install clears what is left.
      }
    }
  }
}

/** Errnos that mean "something else has it open right now", not "cannot ever move". */
const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

/**
 * Move the extracted tree into its final home, retrying once on a transient lock.
 *
 * A freshly extracted 400 MB tree can still be open in an antivirus scanner or
 * the Windows search indexer, which surfaces as EPERM/EBUSY on `rename` (#88).
 * One retry after a short pause clears that; a real failure stays loud and says
 * what to look at, instead of dying as a bare `EPERM`.
 *
 * `deps` exists so the retry branch is testable: a real transient lock needs a
 * second process holding a handle, which is not portable to a unit test (#91).
 */
export async function moveIntoPlace(
  from: string,
  to: string,
  deps: {
    rename?: (from: string, to: string) => void | Promise<void>;
    clear?: (to: string) => void | Promise<void>;
    retryDelayMs?: number;
  } = {},
): Promise<void> {
  const rename = deps.rename ?? renameAsync;
  const clear = deps.clear ?? (async (target: string) => {
    await rm(target, { recursive: true, force: true });
  });

  try {
    await rename(from, to);
    return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!code || !RETRYABLE_RENAME_CODES.has(code)) throw error;

    await new Promise((resolve) => setTimeout(resolve, deps.retryDelayMs ?? 250));

    // Clearing a half-written target is a separate failure mode: if *this*
    // throws, the retry never ran, so it must not be reported as "retry failed".
    try {
      await clear(to);
    } catch (clearError) {
      throw new Error(
        `Could not clear ${to} before moving the extracted Chrome into it ` +
        `(the rename was never retried): ` +
        `${clearError instanceof Error ? clearError.message : String(clearError)}`,
        { cause: clearError },
      );
    }

    try {
      await rename(from, to);
    } catch (retryError) {
      // Both attempts matter: the first says *why we retried*, the second says
      // *why it still failed*. Dropping either sends people debug the wrong thing.
      const retryCode = (retryError as NodeJS.ErrnoException).code ?? "unknown";
      throw new Error(
        `Could not move the extracted Chrome from ${from} to ${to}: ` +
        `first attempt failed with ${code}, retry with ${retryCode}. Something is ` +
        `holding the directory open — exclude it from antivirus / search indexing and retry. ` +
        `Underlying error: ${retryError instanceof Error ? retryError.message : String(retryError)}`,
        { cause: retryError },
      );
    }
  }
}

/** Recursively find a binary by name in a directory tree. */
export function findBinaryRecursive(dir: string, name: string): string | null {
  try {
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry);
      if (entry === name) return full;
      try {
        if (statSync(full).isDirectory()) {
          const found = findBinaryRecursive(full, name);
          if (found) return found;
        }
      } catch {}
    }
  } catch {}
  return null;
}

/**
 * Pick the browser binary out of an extracted Chrome for Testing zip.
 *
 * The names differ per platform — the win64 zip ships `chrome-win64/chrome.exe`
 * while POSIX ships a bare `chrome` and macOS a `.app` bundle. Looking for the
 * literal `chrome` (as this did before #88) never matches on Windows.
 */
export function pickChromeBinary(extractDir: string, platform: Platform): string | null {
  const names = platform.startsWith("mac")
    ? ["Google Chrome for Testing"]
    : [chromeBinaryName(platform)];
  for (const name of names) {
    const found = findBinaryRecursive(extractDir, name);
    if (found) return found;
  }
  return null;
}

/**
 * Resolve a zip entry inside `destDir`, refusing anything that escapes it.
 *
 * fflate hands out `/`-separated names, but an archive can still carry `..`,
 * `\` or an absolute path — and an escaped write here lands wherever the
 * process can write. This is the only place that decides where bytes go.
 */
export function resolveZipEntry(destDir: string, entryName: string): string {
  const root = path.resolve(destDir);
  const target = path.resolve(root, entryName.replace(/\\/g, "/"));
  const rel = path.relative(root, target);
  // `..foo` is a legitimate in-tree name, so only an exact `..` or a `..<sep>`
  // prefix means the entry left the destination.
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Refusing to extract ${JSON.stringify(entryName)} outside ${destDir}`);
  }
  return target;
}

/**
 * Extract a zip into `destDir` with no external tool.
 *
 * Windows-only, and deliberately so (#88): fflate's `Unzip` does not expose the
 * central directory's external attributes, so it writes every entry as a plain
 * 0666 file. That is fine for the win64 zip, but on macOS Chrome for Testing
 * relies on 5 **symlinks** (`.../Framework.framework/Versions/Current` and
 * friends) and 13 executables with the exec bit — flattening those turns a
 * working install into one that dyld/spawn rejects *while still looking
 * installed*, which then never heals because `ensureBinary()` sees the file.
 * POSIX platforms therefore keep the host `unzip` (`extractChromeZip`).
 *
 * Entries are written as they are decoded, so peak memory stays at one chunk
 * rather than the whole archive. Note what that costs on Windows: `Unzip`
 * streams local file headers and never reads the central directory or the CRC,
 * so this path has no checksum at all. HTTPS covers transport, and
 * `downloadAndExtractChrome` only verifies that the binary landed. Truncation
 * usually dies while decoding (`invalid zip data`), or reports `no zip entries
 * found` when not even one local file header survived — but a cut that lands
 * inside an entry can also decode "successfully" into quietly wrong bytes, and
 * so can a payload corrupted in place. Nothing here would notice either.
 */
const EXTRACT_READ_CHUNK_BYTES = 256 * 1024; // 256 KiB

type ExtractOp =
  | { kind: "mkdir"; dir: string; entry: string }
  | { kind: "open"; target: string; entry: string }
  | { kind: "write"; data: Uint8Array; entry: string }
  | { kind: "close"; entry: string };

async function writeAllToHandle(handle: FileHandle, data: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < data.length) {
    const { bytesWritten } = await handle.write(data, offset, data.length - offset);
    offset += bytesWritten;
  }
}

export async function extractZip(zipPath: string, destDir: string): Promise<void> {
  await mkdir(destDir, { recursive: true });

  let currentEntry = "";
  let sawEntry = false;
  let pendingOps: ExtractOp[] = [];

  const unzipper = new Unzip((file) => {
    currentEntry = file.name;
    sawEntry = true;
    if (file.name.endsWith("/")) {
      const dir = resolveZipEntry(destDir, file.name);
      pendingOps.push({ kind: "mkdir", dir, entry: file.name });
      return; // directory entry: nothing to write
    }

    const target = resolveZipEntry(destDir, file.name);
    pendingOps.push({ kind: "open", target, entry: file.name });

    const entryName = file.name;
    file.ondata = (err, chunk, final) => {
      if (err) {
        currentEntry = entryName;
        throw err;
      }
      if (chunk?.length) {
        pendingOps.push({ kind: "write", data: chunk, entry: entryName });
      }
      if (final) {
        pendingOps.push({ kind: "close", entry: entryName });
      }
    };
    file.start();
  });
  unzipper.register(UnzipInflate);
  // Stored (uncompressed) entries — e.g. empty files — need a pass-through
  // decoder, otherwise `start()` throws "no decompression stream".
  unzipper.register(UnzipPassThrough);

  const source = await open(zipPath, "r");
  let activeHandle: FileHandle | null = null;

  const closeActiveHandle = async (): Promise<void> => {
    const handle = activeHandle;
    activeHandle = null;
    if (handle) {
      await handle.close();
    }
  };

  const drainPendingOps = async (): Promise<void> => {
    const ops = pendingOps;
    pendingOps = [];
    for (const op of ops) {
      currentEntry = op.entry;
      if (op.kind === "mkdir") {
        await mkdir(op.dir, { recursive: true });
      } else if (op.kind === "open") {
        await closeActiveHandle();
        await mkdir(path.dirname(op.target), { recursive: true });
        activeHandle = await open(op.target, "w");
      } else if (op.kind === "write") {
        if (!activeHandle) {
          throw new Error(`Unexpected write without open file handle for ${op.entry}`);
        }
        await writeAllToHandle(activeHandle, op.data);
      } else if (op.kind === "close") {
        await closeActiveHandle();
      }
    }
  };

  try {
    const buffer = Buffer.alloc(EXTRACT_READ_CHUNK_BYTES);
    for (;;) {
      const { bytesRead } = await source.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) {
        unzipper.push(new Uint8Array(0), true);
        await drainPendingOps();
        break;
      }
      // Copy before pushing: a stored entry is handed back as the very chunk we
      // pushed, and `buffer` is reused by the next read.
      const chunk = Uint8Array.from(buffer.subarray(0, bytesRead));
      // A short read is not EOF for a regular file; only `bytesRead === 0` is.
      unzipper.push(chunk, false);
      await drainPendingOps();
      // Yield to the event loop between chunks so HTTP /status probes and timers fire.
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  } catch (error) {
    throw new Error(
      `Failed to extract ${path.basename(zipPath)}` +
      `${currentEntry ? ` at ${JSON.stringify(currentEntry)}` : ""}: ` +
      `${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    try {
      await closeActiveHandle();
    } catch {
      // Best-effort descriptor cleanup on error.
    }
    try {
      await source.close();
    } catch {
      // Best-effort descriptor cleanup on error.
    }
  }

  // `Unzip` scans for local file headers instead of reading the central
  // directory, so arbitrary bytes simply yield no entries and no error. Say so
  // here — "binary not found" for a truncated download sends people the wrong way.
  if (!sawEntry) {
    throw new Error(
      `Failed to extract ${path.basename(zipPath)}: no zip entries found — ` +
      `the download is not a valid archive`,
    );
  }
}

/**
 * Extract the Chrome for Testing zip for `platform`.
 *
 * Windows → fflate (no host `unzip`, and the win64 zip has no symlinks or
 * exec bits that matter). macOS/Linux → host `unzip`, which restores symlinks
 * and permissions; see `extractZip` for why that is not optional there.
 */
export async function extractChromeZip(
  zipPath: string,
  destDir: string,
  platform: Platform,
  extractors: {
    fflate?: (zipPath: string, destDir: string) => void | Promise<void>;
    hostUnzip?: (zipPath: string, destDir: string) => void | Promise<void>;
  } = {},
): Promise<void> {
  if (platform !== "win64") {
    await (extractors.hostUnzip ?? hostUnzipExtract)(zipPath, destDir);
    return;
  }
  await (extractors.fflate ?? extractZip)(zipPath, destDir);
}

/**
 * POSIX path: let the system `unzip` do it, because it is the only thing that
 * restores symlinks and modes (see `extractZip`).
 *
 * Arguments go straight to `execFile` rather than through a shell: the
 * paths come from `BB_BROWSER_HOME`, so a `"` or `$(...)` in the home path
 * would otherwise be shell syntax.
 */
async function hostUnzipExtract(zipPath: string, destDir: string): Promise<void> {
  try {
    await new Promise<void>((resolve, reject) => {
      execFile(
        "unzip",
        ["-q", "-o", zipPath, "-d", destDir],
        { maxBuffer: 10 * 1024 * 1024 },
        (error) => {
          if (error) reject(error);
          else resolve();
        },
      );
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const hint = code === "ENOENT"
      ? "`unzip` is not installed — install it (e.g. `apt-get install unzip`) or use --no-chrome."
      : (error instanceof Error ? error.message : String(error));
    throw new Error(`Failed to extract ${path.basename(zipPath)}: ${hint}`);
  }
}

/** Find the top-level directory inside an extract dir (for macOS .app bundles). */
function findAppBundleRoot(extractDir: string): string | null {
  try {
    const entries = readdirSync(extractDir);
    // Chrome for Testing zips contain a single top-level dir like "chrome-mac-arm64/"
    const dirs = entries.filter(e => {
      try { return statSync(path.join(extractDir, e)).isDirectory(); } catch { return false; }
    });
    if (dirs.length === 1) return path.join(extractDir, dirs[0]);
  } catch {}
  return null;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface ChromeManager {
  /** Ensure a Chrome binary is available. Returns the binary path. */
  ensureBinary(): Promise<string>;

  /** Launch Chrome on the given port. Returns the child process. */
  launch(port: number, options?: LaunchOptions): ChildProcess;

  /** Wait for CDP to be ready on the given port. */
  waitForCdp(host: string, port: number, timeoutMs?: number, signal?: AbortSignal): Promise<void>;
}

function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const err = new Error(
    typeof signal.reason === "string" && signal.reason
      ? signal.reason
      : "CDP wait aborted",
  );
  err.name = "AbortError";
  return err;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(abortError(signal));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface LaunchOptions {
  windowSize?: string; // e.g. "1920,1080"
  userDataDir?: string;
  /** Chrome `--profile-directory=<name>` when reusing a named profile snapshot. */
  profileDirectory?: string;
  /** Specific browser executable matched to the profile's browser family or --executable-path. */
  executablePath?: string;
  /** Launch off-screen / hidden for explicit background or container workflows. */
  offscreen?: boolean;
  /** Launch in new headless mode (`--headless=new`). Defaults to false (headed). */
  headless?: boolean;
  /** Outbound proxy server URL (`--proxy-server=<proxy>`). */
  proxy?: string;
  /** Proxy bypass rules (`--proxy-bypass-list=<bypass>`). */
  proxyBypass?: string;
}

export interface ChromeManagerDeps {
  /**
   * Test seam for the system-browser probe. Everything else (download,
   * extraction, launch) stays real, so this can pin "no system Chrome" on a
   * machine that has one.
   */
  findSystemChrome?: () => string | null;
  /** Test seam for spawning the browser process. */
  spawn?: typeof spawn;
}

export function createChromeManager(deps: ChromeManagerDeps = {}): ChromeManager {
  const platform = detectPlatform();
  const findSystem = deps.findSystemChrome ?? findSystemChrome;
  const spawnProcess = deps.spawn ?? spawn;
  // Cache the resolved binary path after ensureBinary()
  let resolvedBinary: string | null = null;
  // Whether that cached path came from system discovery. Remembered instead of
  // re-walking the probe list in launch(), which on linux costs up to four
  // timed `which` calls per spawn.
  let resolvedIsSystem = false;

  return {
    async ensureBinary(): Promise<string> {
      // 1. System Chrome (best — full browser, user-installed)
      const systemChrome = findSystem();
      if (systemChrome) {
        console.error(`${LOG_PREFIX} Using system Chrome at ${systemChrome}`);
        resolvedBinary = systemChrome;
        resolvedIsSystem = true;
        return systemChrome;
      }

      // 2. Previously downloaded Chrome for Testing
      if (platform) {
        const managed = chromePath(platform);
        if (existsSync(managed)) {
          const version = installedVersion();
          console.error(`${LOG_PREFIX} Using managed Chrome ${version ?? "unknown"} at ${managed}`);
          resolvedBinary = managed;
          resolvedIsSystem = false;
          return managed;
        }
      }

      // 3. Download Chrome for Testing
      if (!platform) {
        throw unsupportedPlatformError();
      }

      console.error(`${LOG_PREFIX} No Chrome found — downloading Chrome for Testing...`);
      const binary = await downloadAndExtractChrome(platform);
      resolvedBinary = binary;
      resolvedIsSystem = false;
      return binary;
    },

    launch(port: number, options?: LaunchOptions): ChildProcess {
      // Explicit executable override (`--executable-path` / `BB_CHROME_EXECUTABLE_PATH` /
      // profile-matched binary) must be validated upfront and fail fast instead of
      // silently falling back to system Chrome or downloading Chrome for Testing.
      const requestedExecutable =
        options?.executablePath?.trim() || process.env.BB_CHROME_EXECUTABLE_PATH?.trim() || undefined;
      const explicitExecutable = requestedExecutable
        ? validateExecutablePath(requestedExecutable)
        : null;
      // Only walk the probe list when ensureBinary() has not already decided.
      const systemChrome = explicitExecutable || resolvedBinary ? null : findSystem();
      const binary =
        explicitExecutable ??
        resolvedBinary ??
        systemChrome ??
        (platform ? chromePath(platform) : null);
      if (!binary || !existsSync(binary)) {
        // On win32/arm64 there is nothing to download, so "run ensureBinary()"
        // would send the caller in a circle; say what is actually wrong.
        throw platform
          ? new Error(`No Chrome binary available. Run ensureBinary() first.`)
          : unsupportedPlatformError();
      }

      const defaultUserDataDir = defaultChromeUserDataDir();
      const userDataDir = options?.userDataDir ?? defaultUserDataDir;
      const isDefaultManagedProfile = path.resolve(userDataDir) === path.resolve(defaultUserDataDir);
      const windowSize = options?.windowSize ?? process.env.CHROME_WINDOW_SIZE ?? "1920,1080";
      const envHeadless =
        process.env.BB_CHROME_HEADLESS === "1" ||
        process.env.BB_CHROME_HEADLESS?.toLowerCase() === "true";
      const headless = options?.headless ?? envHeadless;
      const rawProxy = options?.proxy?.trim() || process.env.BB_CHROME_PROXY?.trim() || undefined;
      const proxyServer = rawProxy ? parseProxyConfig(rawProxy).server : undefined;
      const proxyBypass =
        options?.proxyBypass?.trim() || process.env.BB_CHROME_PROXY_BYPASS?.trim() || undefined;
      const offscreen =
        !headless &&
        (options?.offscreen === true ||
          process.env.BB_CHROME_OFFSCREEN === "1" ||
          process.env.BB_BROWSER_BACKGROUND === "1");

      mkdirSync(userDataDir, { recursive: true });

      // Headed mode remains the default for interactive desktop sign-in workflows.
      // Headless (`--headless=new`), proxy, and off-screen positioning are gated
      // behind explicit options or environment variables.
      // Intentionally omits --use-mock-keychain so OS keychain / DPAPI cookie
      // decryption works when reusing cloned local Chrome profiles.
      const args = [
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${userDataDir}`,
        ...(options?.profileDirectory
          ? [`--profile-directory=${options.profileDirectory}`]
          : []),
        ...(headless ? ["--headless=new"] : []),
        ...(proxyServer ? [`--proxy-server=${proxyServer}`] : []),
        ...(proxyBypass ? [`--proxy-bypass-list=${proxyBypass}`] : []),
        `--window-size=${windowSize}`,
        ...(offscreen ? ["--window-position=-3200,-3200"] : []),
        "--no-first-run",
        "--disable-default-apps",
      ];

      if (process.env.BB_CHROME_NO_SANDBOX === "1") {
        console.error(
          `${LOG_PREFIX} WARNING: Chrome sandbox disabled via BB_CHROME_NO_SANDBOX=1`,
        );
        args.push("--no-sandbox");
      }

      args.push("about:blank");

      const isSystem = explicitExecutable
        ? true
        : resolvedBinary
          ? resolvedIsSystem
          : binary === systemChrome;
      const label = isSystem ? "system Chrome" : `managed Chrome ${installedVersion() ?? ""}`;
      console.error(`${LOG_PREFIX} Launching ${label.trim()} on port ${port}`);

      const child = spawnProcess(binary, args, {
        stdio: ["ignore", "ignore", "pipe"],
        detached: false,
        ...(offscreen || headless ? { windowsHide: true } : {}),
      });

      child.stderr?.on("data", (data: Buffer) => {
        const line = data.toString().trim();
        if (line) console.error(`${LOG_PREFIX} ${line}`);
      });

      child.on("error", (err) => {
        console.error(`${LOG_PREFIX} Failed to spawn process: ${err.message}`);
      });

      child.on("exit", (code, signal) => {
        console.error(`${LOG_PREFIX} Process exited (code=${code}, signal=${signal})`);
      });

      // Write CDP port file for default managed profile discovery only; custom
      // and temporary snapshot profiles must not pollute the default port file.
      if (isDefaultManagedProfile) {
        const browserDir = getBrowserDir();
        const portFile = path.join(browserDir, "cdp-port");
        mkdirSync(browserDir, { recursive: true });
        writeFileSync(portFile, String(port));
      }

      return child;
    },

    async waitForCdp(
      host: string,
      port: number,
      timeoutMs = 15000,
      signal?: AbortSignal,
    ): Promise<void> {
      if (signal?.aborted) {
        throw abortError(signal);
      }

      const deadline = Date.now() + timeoutMs;

      while (Date.now() < deadline) {
        if (signal?.aborted) {
          throw abortError(signal);
        }
        try {
const timeoutSignal = AbortSignal.timeout(2000);
          const resp = await fetch(`http://${host}:${port}/json/version`, {
            signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
          });
          if (resp.ok) {
            const info = (await resp.json()) as { Browser?: string };
            if (signal?.aborted) {
              throw abortError(signal);
            }
            console.error(`${LOG_PREFIX} CDP ready: ${info.Browser ?? "unknown"}`);
            return;
          }
        } catch {
          if (signal?.aborted) {
            throw abortError(signal);
          }
          // Not ready yet
        }
        if (signal?.aborted) {
          throw abortError(signal);
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await sleep(Math.min(500, remaining), signal);
      }

      if (signal?.aborted) {
        throw abortError(signal);
      }
      throw new Error(`CDP not ready at ${host}:${port} after ${timeoutMs}ms`);
    },
  };
}
