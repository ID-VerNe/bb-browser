/**
 * Hub bridge — connects daemon directly to Pinix Hub via gRPC ProviderStream.
 *
 * Extracted from bin/bb-browser-provider.ts and adapted to call
 * dispatchRequest() directly instead of HTTP round-tripping to daemon.
 */

import {
  readFileSync,
  existsSync,
  mkdirSync,
  writeFileSync,
  chmodSync,
  renameSync,
  rmSync,
createWriteStream,
  unlinkSync,
} from "node:fs";
import {
  access as accessAsync,
  lstat as lstatAsync,
  mkdir as mkdirAsync,
  readdir as readdirAsync,
  readFile as readFileAsync,
  realpath as realpathAsync,
  stat as statAsync,
  unlink as unlinkAsync,
  writeFile as writeFileAsync,
} from "node:fs/promises";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { join, dirname, resolve, extname, relative, sep } from "node:path";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { homedir, platform, arch } from "node:os";
import { create } from "@bufbuild/protobuf";
import { createClient, type CallOptions } from "@connectrpc/connect";
import { createGrpcTransport } from "@connectrpc/connect-node";
import {
  HubService,
  type ProviderMessage,
  type HubMessage,
  type InvokeCommand,
  type DataCommand,
  ProviderMessageSchema,
  RegisterRequestSchema,
  ClipRegistrationSchema,
  InvokeResultSchema,
  DataResultSchema,
  DataEntrySchema,
  DataStatSchema,
  HeartbeatSchema,
  HubErrorSchema,
} from "@pinixai/hub-client";

import { COMMANDS, commandToJsonSchema } from "@bb-browser/shared";
import type { Request } from "@bb-browser/shared";
import { DAEMON_DIR as SHARED_DAEMON_DIR } from "@bb-browser/shared";

import { CdpConnection } from "./cdp-connection.js";
import {
  BB_VIEWER_MANIFEST,
  BB_VIEWER_VERSION,
  getExpectedStreamerSha256,
  type StreamerReleaseManifest,
  type ViewerPlatformKey,
} from "./streamer-manifest.js";
import { dispatchRequest } from "./command-dispatch.js";
import {
  DAEMON_ERROR_CODES,
  DaemonError,
  assertDataCommandTokenUnsupported,
  assertHubCommandAllowed,
  expectedClipToken,
  resolveWithinRootAsync,
  sanitizeClipName,
  verifyClipToken,
} from "./security.js";

/**
 * Map a thrown daemon error to a structured HubError.code value.
 * Prefers explicit DaemonError / `.code` properties and falls back to
 * message matching for errors serialized across dispatchRequest().
 */
export function classifyHubErrorCode(err: unknown): string {
  if (err && typeof err === "object" && "code" in err) {
    const rawCode = (err as { code?: unknown }).code;
    if (typeof rawCode === "string" && DAEMON_ERROR_CODES.has(rawCode)) {
      return rawCode;
    }
  }
  const msg = err instanceof Error ? err.message : String(err ?? "");
  const lower = msg.toLowerCase();
  if (lower.includes("invalid clip token")) return "unauthenticated";
  if (lower.includes("blocked by --allowed-domains") || lower.includes("domain blocked")) return "domain_blocked";
  if (lower.includes("chrome not connected") || lower.includes("cdp at ")) return "chrome_disconnected";
  if (lower.includes("tab not found") || lower.includes("no page target")) return "tab_not_found";
  if (lower.includes("--no-streamer-download") || lower.includes("bb_no_streamer_download") || lower.includes("automatic download is disabled")) {
    return "streamer_opt_out";
  }
  if (lower.includes("no pre-built bb-viewer")) return "streamer_unsupported_platform";
  if (lower.includes("sha-256 mismatch") || lower.includes("sha256 checksum failed")) {
    return "streamer_checksum_mismatch";
  }
  return "internal";
}

// ---------------------------------------------------------------------------
// Types the hub client does not re-export (#57)
// ---------------------------------------------------------------------------

// Oneof payload helper. `getClipWebCommand` lives on HubMessage (server →
// client), not ProviderMessage.
type HubPayload<C extends HubMessage["payload"]["case"]> =
  Extract<HubMessage["payload"], { case: C }>["value"];
type GetClipWebCommand = HubPayload<"getClipWebCommand">;

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const LOG_PREFIX = "[hub-bridge]";
const PROVIDER_NAME = "bb-browser";
const BROWSER_CLIP_ALIAS = "browser";
const BROWSER_CLIP_PACKAGE = "browser";
const BROWSER_CLIP_DOMAIN = "\u6d4f\u89c8\u5668";
const RECONNECT_DELAY_MS = 5000;
const REGISTER_TIMEOUT_MS = 10000;
const HEARTBEAT_INTERVAL_MS = 15000;

const STREAMER_PORT = "3334";
const STREAMER_API_BASE = `http://127.0.0.1:${STREAMER_PORT}`;

export const DEFAULT_MAX_DATA_FILE_BYTES = 10 * 1024 * 1024; // 10 MiB
export const DEFAULT_MAX_CLIP_DATA_BYTES = 50 * 1024 * 1024; // 50 MiB
export const GRPC_FRAME_OVERHEAD_BYTES = 1 * 1024 * 1024; // 1 MiB framing overhead
const MAX_GRPC_READ_BYTES = 0xffffffff;

function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return fallback;
  return parsed;
}

export function getMaxDataFileBytes(env: NodeJS.ProcessEnv = process.env): number {
  return parsePositiveIntEnv(env.BB_MAX_DATA_FILE_BYTES, DEFAULT_MAX_DATA_FILE_BYTES);
}

export function getMaxClipDataBytes(env: NodeJS.ProcessEnv = process.env): number {
  return parsePositiveIntEnv(env.BB_MAX_CLIP_DATA_BYTES, DEFAULT_MAX_CLIP_DATA_BYTES);
}

export function getGrpcReadMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  return Math.min(getMaxDataFileBytes(env) + GRPC_FRAME_OVERHEAD_BYTES, MAX_GRPC_READ_BYTES);
}

function getPinixDataRoot(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.PINIX_HOME || join(homedir(), ".pinix"), "data");
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// ---------------------------------------------------------------------------
// Package version
// ---------------------------------------------------------------------------

function readPackageVersion(): string {
  try {
    // Resolve relative to this file — works for both dev and built paths
    const currentDir = dirname(fileURLToPath(import.meta.url));
    const candidates = [
      resolve(currentDir, "../../../package.json"),   // dev: packages/daemon/src/
      resolve(currentDir, "../../package.json"),       // built: packages/daemon/dist/
      resolve(currentDir, "../package.json"),           // release bundle: dist/
    ];
    for (const p of candidates) {
      try {
        const pkg = JSON.parse(readFileSync(p, "utf-8")) as { version?: string };
        if (pkg.version) return pkg.version.trim();
      } catch {}
    }
    return "0.0.0";
  } catch {
    return "0.0.0";
  }
}

const CLIP_VERSION = readPackageVersion();

// ---------------------------------------------------------------------------
// Streamer (viewer) sidecar management
// ---------------------------------------------------------------------------

export type StreamerReadinessState = "idle" | "downloading" | "starting" | "ready" | "error";

export interface StreamerStatus {
  state: StreamerReadinessState;
  error?: string;
  error_code?: string;
  downloadedBytes?: number;
  totalBytes?: number;
}

let streamerProcess: ChildProcess | null = null;
let streamerCredCleanup: (() => void) | null = null;
let streamerStartPromise: Promise<void> | null = null;
let streamerGeneration = 0;
let activeHubUrl: string | null = null;
let streamerState: StreamerReadinessState = "idle";
let streamerError: string | null = null;
let streamerErrorCode: string | null = null;
let streamerDownloadedBytes: number | null = null;
let streamerTotalBytes: number | null = null;
const downloadStreamerInFlight = new Map<string, Promise<void>>();

export function getStreamerStatus(): StreamerStatus {
  if (streamerState === "ready" && (!streamerProcess || streamerProcess.killed)) {
    streamerState = "idle";
    streamerError = null;
    streamerErrorCode = null;
    streamerDownloadedBytes = null;
    streamerTotalBytes = null;
  }
  if (streamerState === "downloading") {
    const status: StreamerStatus = { state: "downloading" };
    if (streamerDownloadedBytes !== null) {
      status.downloadedBytes = streamerDownloadedBytes;
    }
    if (streamerTotalBytes !== null && streamerTotalBytes > 0) {
      status.totalBytes = streamerTotalBytes;
    }
    return status;
  }
  if (streamerState === "error" && streamerError) {
    return streamerErrorCode
      ? { state: "error", error: streamerError, error_code: streamerErrorCode }
      : { state: "error", error: streamerError };
  }
  return { state: streamerState };
}

export interface TurnCredentials {
  url: string;
  username: string;
  password: string;
}

export type TurnCredMode = "file" | "env:BB_VIEWER_TURN_CRED" | "env:TURN_CRED" | "argv";

export interface StreamerSpawnConfig {
  args: string[];
  env: NodeJS.ProcessEnv;
  credFilePath?: string;
  cleanup: () => void;
}

const REDACTED = "<redacted>";

/**
 * Redact TURN password values from streamer argv before logging to stderr.
 * Handles both `--turn-cred <value>` / `-turn-cred <value>` and inline
 * `--turn-cred=<value>` / `-turn-cred=<value>` forms.
 */
export function redactStreamerArgs(args: readonly string[]): string[] {
  const redacted: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--turn-cred" || arg === "-turn-cred") {
      redacted.push(arg);
      if (i + 1 < args.length) {
        redacted.push(REDACTED);
        i++;
      }
      continue;
    }
    if (arg.startsWith("--turn-cred=")) {
      redacted.push(`--turn-cred=${REDACTED}`);
      continue;
    }
    if (arg.startsWith("-turn-cred=")) {
      redacted.push(`-turn-cred=${REDACTED}`);
      continue;
    }
    redacted.push(arg);
  }
  return redacted;
}

/**
 * Inspect `bb-viewer --help` output to determine whether the binary supports
 * receiving TURN credentials outside of argv.
 */
export function parseStreamerHelpForTurnCredMode(helpText: string): TurnCredMode {
  if (/--?turn-cred-file\b/.test(helpText)) return "file";
  if (/\bBB_VIEWER_TURN_CRED\b/.test(helpText)) return "env:BB_VIEWER_TURN_CRED";
  if (/\bTURN_CRED\b/.test(helpText)) return "env:TURN_CRED";
  return "argv";
}

function detectStreamerTurnCredMode(bin: string): TurnCredMode {
  let helpText = "";
  try {
    helpText = execFileSync(bin, ["--help"], {
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (err) {
    // Go's flag package prints usage to stderr and exits non-zero (code 2).
    const e = err as { stdout?: string | Buffer; stderr?: string | Buffer };
    helpText = `${e.stdout ?? ""}\n${e.stderr ?? ""}`;
  }
  return parseStreamerHelpForTurnCredMode(helpText);
}

/**
 * Build streamer spawn arguments and environment, avoiding `--turn-cred` argv
 * whenever the streamer binary supports a `0o600` credential file or env var.
 */
export function buildStreamerSpawnConfig(
  bin: string,
  turnCreds: TurnCredentials | null,
  options: {
    turnCredMode?: TurnCredMode;
    credDir?: string;
    baseEnv?: NodeJS.ProcessEnv;
  } = {},
): StreamerSpawnConfig {
  // Streamer no longer needs --cdp-port; daemon provides CDP WebSocket URLs
  // via the /command endpoint.
  const args = ["--api-only", "--port", STREAMER_PORT];
  const env: NodeJS.ProcessEnv = { ...(options.baseEnv ?? process.env) };
  let credFilePath: string | undefined;
  let cleaned = false;

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (credFilePath) {
      try {
        unlinkSync(credFilePath);
      } catch {}
    }
  };

  if (turnCreds) {
    args.push("--turn-url", turnCreds.url, "--turn-user", turnCreds.username);
    const mode = options.turnCredMode ?? detectStreamerTurnCredMode(bin);
    if (mode === "file") {
      const credDir = options.credDir ?? SHARED_DAEMON_DIR;
      mkdirSync(credDir, { recursive: true });
      credFilePath = join(credDir, `turn-cred-${process.pid}-${randomBytes(8).toString("hex")}`);
      writeFileSync(credFilePath, turnCreds.password, { mode: 0o600, flag: "wx" });
      if (process.platform !== "win32") {
        try {
          chmodSync(credFilePath, 0o600);
        } catch {}
      }
      args.push("--turn-cred-file", credFilePath);
    } else if (mode === "env:BB_VIEWER_TURN_CRED") {
      env.BB_VIEWER_TURN_CRED = turnCreds.password;
    } else if (mode === "env:TURN_CRED") {
      env.TURN_CRED = turnCreds.password;
    } else {
      args.push("--turn-cred", turnCreds.password);
    }
  }

  return { args, env, credFilePath, cleanup };
}

async function fetchTurnCredentials(): Promise<TurnCredentials | null> {
  // 1. Try Hub API (secret stays server-side)
  if (activeHubUrl) {
    try {
      const hubBase = activeHubUrl.replace(/\/$/, "");
      const resp = await fetch(`${hubBase}/turn/credentials`, { signal: AbortSignal.timeout(5000) });
      if (resp.ok) {
        const data = await resp.json() as TurnCredentials;
        if (data.url && data.username && data.password) return data;
      }
    } catch {}
  }

  // 2. Fall back to env vars (standalone / no-hub mode)
  const turnUrl = process.env.TURN_URL;
  const turnSecret = process.env.TURN_SECRET;
  if (turnUrl && turnSecret) {
    const { username, password } = generateTurnCredentials(turnSecret);
    return { url: turnUrl, username, password };
  }

  return null;
}

export { BB_VIEWER_VERSION };
export const BB_VIEWER_SHA256 = BB_VIEWER_MANIFEST.sha256;

export function viewerPlatformKey(): ViewerPlatformKey | null {
  const p = platform();
  const a = arch();
  if (p === "darwin" && a === "arm64") return "darwin-arm64";
  if (p === "darwin" && a === "x64") return "darwin-x64";
  if (p === "linux" && a === "x64") return "linux-amd64";
  return null;
}

export function isStreamerDownloadDisabled(flag?: boolean): boolean {
  return flag === true || process.env.BB_NO_STREAMER_DOWNLOAD === "1";
}

export interface DownloadStreamerOptions {
  platformKey?: ViewerPlatformKey | null;
  manifest?: StreamerReleaseManifest;
  onProgress?: (downloadedBytes: number, totalBytes?: number) => void;
}

export async function downloadStreamerBinary(
  destPath: string,
  options?: DownloadStreamerOptions,
): Promise<void> {
  const inflightKey = resolve(destPath);
  const existing = downloadStreamerInFlight.get(inflightKey);
  if (existing) {
    return existing;
  }

  const run = (async () => {
    const key = options && "platformKey" in options ? options.platformKey : viewerPlatformKey();
    if (!key) {
      throw new DaemonError(
        `No pre-built bb-viewer for ${platform()}/${arch()}`,
        "streamer_unsupported_platform",
      );
    }

    const manifest = options?.manifest ?? BB_VIEWER_MANIFEST;
    const expectedSha256 = getExpectedStreamerSha256(key, manifest);

    const url = `${manifest.baseUrl}/bb-viewer-${key}`;
    console.error(`${LOG_PREFIX} Downloading bb-viewer ${manifest.version} from ${url}...`);

    const resp = await fetch(url, { signal: AbortSignal.timeout(60000) });
    if (!resp.ok || !resp.body) throw new Error(`Failed to download bb-viewer: ${resp.status}`);

    const rawContentLength = resp.headers.get("content-length");
    const parsedLength = rawContentLength ? Number(rawContentLength) : NaN;
    const totalBytes = Number.isFinite(parsedLength) && parsedLength > 0 ? parsedLength : undefined;
    let downloadedBytes = 0;
    options?.onProgress?.(0, totalBytes);

    mkdirSync(dirname(destPath), { recursive: true });
    const tmpPath = `${destPath}.tmp-${process.pid}-${randomBytes(8).toString("hex")}`;

    try {
      const hash = createHash("sha256");
      const hasher = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          hash.update(chunk);
          downloadedBytes += chunk.length;
          options?.onProgress?.(downloadedBytes, totalBytes);
          callback(null, chunk);
        },
      });

      await pipeline(
        resp.body,
        hasher,
        createWriteStream(tmpPath, { mode: 0o600, flags: "wx" }),
      );

      const actualSha256 = hash.digest("hex").toLowerCase();
      const actualBuf = Buffer.from(actualSha256, "hex");
      const expectedBuf = Buffer.from(expectedSha256, "hex");
      if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
        throw new DaemonError(
          `SHA-256 mismatch (sha256 checksum failed for bb-viewer-${key} ${manifest.version}): ` +
            `expected ${expectedSha256}, got ${actualSha256}`,
          "streamer_checksum_mismatch",
        );
      }

      renameSync(tmpPath, destPath);
      chmodSync(destPath, 0o755);
      console.error(`${LOG_PREFIX} bb-viewer ${manifest.version} installed at ${destPath} (sha256: ${actualSha256})`);
    } catch (err) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Best-effort cleanup; never mask the original download/integrity error.
      }
      throw err;
    }
  })();

  downloadStreamerInFlight.set(inflightKey, run);
  try {
    await run;
  } finally {
    if (downloadStreamerInFlight.get(inflightKey) === run) {
      downloadStreamerInFlight.delete(inflightKey);
    }
  }
}

export interface EnsureStreamerBinaryOptions {
  noStreamerDownload?: boolean;
  localPath?: string;
  findInPath?: () => string | null;
  downloadOptions?: DownloadStreamerOptions;
  onDownloadStart?: () => void;
}

async function defaultFindStreamerInPath(): Promise<string | null> {
  try {
    const { execSync } = await import("node:child_process");
    const which = execSync("which bb-viewer 2>/dev/null", { encoding: "utf8", timeout: 3000 }).trim();
    if (which && existsSync(which)) return which;
  } catch {}
  return null;
}

export async function ensureStreamerBinary(options?: EnsureStreamerBinaryOptions): Promise<string> {
  // 1. Check local install
  const localPath = options?.localPath ?? join(SHARED_DAEMON_DIR, "bin", "bb-viewer");
  if (existsSync(localPath)) return localPath;

  // 2. Check PATH
  const fromPath = options?.findInPath
    ? options.findInPath()
    : await defaultFindStreamerInPath();
  if (fromPath && existsSync(fromPath)) return fromPath;

  // 3. Respect opt-out before making any network request
  if (isStreamerDownloadDisabled(options?.noStreamerDownload)) {
    throw new DaemonError(
      `bb-viewer binary not found at ${localPath} or on PATH, and automatic download is disabled ` +
        `(--no-streamer-download or BB_NO_STREAMER_DOWNLOAD=1). ` +
        `Install bb-viewer manually to ${localPath} (chmod 0755) or place it on PATH.`,
      "streamer_opt_out",
    );
  }

  // 4. Auto-download pinned release with SHA-256 verification
  options?.onDownloadStart?.();
  await downloadStreamerBinary(localPath, options?.downloadOptions);
  return localPath;
}

function generateTurnCredentials(secret: string, ttlSeconds = 86400): { username: string; password: string } {
  const expiry = Math.floor(Date.now() / 1000) + ttlSeconds;
  const username = `${expiry}:bbviewer`;
  const password = createHmac("sha1", secret).update(username).digest("base64");
  return { username, password };
}

export interface EnsureStreamerOptions extends EnsureStreamerBinaryOptions {
  spawnImpl?: typeof spawn;
  healthTimeoutMs?: number;
  healthPollIntervalMs?: number;
}

export async function ensureStreamer(options?: EnsureStreamerOptions): Promise<void> {
  if (streamerStartPromise) {
    return streamerStartPromise;
  }

  const generation = streamerGeneration;
  const assertNotCancelled = (): void => {
    if (generation !== streamerGeneration) {
      throw new Error("Streamer startup cancelled");
    }
  };

  const startPromise = (async (): Promise<void> => {
    try {
      if (streamerProcess && !streamerProcess.killed) {
        try {
          const resp = await fetch(`${STREAMER_API_BASE}/health`, { signal: AbortSignal.timeout(2000) });
          if (resp.ok) {
            assertNotCancelled();
            streamerState = "ready";
            streamerError = null;
            streamerErrorCode = null;
            streamerDownloadedBytes = null;
            streamerTotalBytes = null;
            return;
          }
        } catch {}
        assertNotCancelled();
        try { streamerProcess.kill(); } catch {}
        streamerProcess = null;
        streamerCredCleanup?.();
        streamerCredCleanup = null;
      }

      assertNotCancelled();
      streamerState = "starting";
      streamerError = null;
      streamerErrorCode = null;
      streamerDownloadedBytes = null;
      streamerTotalBytes = null;

      const userOnProgress = options?.downloadOptions?.onProgress;
      const bin = await ensureStreamerBinary({
        ...options,
        downloadOptions: {
          ...options?.downloadOptions,
          onProgress: (downloadedBytes, totalBytes) => {
            if (generation === streamerGeneration) {
              streamerDownloadedBytes = downloadedBytes;
              streamerTotalBytes = totalBytes ?? null;
            }
            userOnProgress?.(downloadedBytes, totalBytes);
          },
        },
        onDownloadStart: () => {
          if (generation === streamerGeneration) {
            streamerState = "downloading";
            streamerError = null;
            streamerErrorCode = null;
            streamerDownloadedBytes = 0;
            streamerTotalBytes = null;
          }
          options?.onDownloadStart?.();
        },
      });
      assertNotCancelled();

      streamerState = "starting";
      streamerError = null;
      streamerErrorCode = null;
      streamerDownloadedBytes = null;
      streamerTotalBytes = null;

      // TURN relay for WebRTC NAT traversal.
      // Fetch temporary credentials from Hub API (secret stays server-side).
      // Fall back to env vars for standalone (no-hub) mode.
      const turnCreds = await fetchTurnCredentials();
      assertNotCancelled();

      const spawnConfig = buildStreamerSpawnConfig(bin, turnCreds);
      const loggedArgs = redactStreamerArgs(spawnConfig.args);

      console.error(`${LOG_PREFIX} Spawning streamer: ${bin} ${loggedArgs.join(" ")}`);
      const spawnFn = options?.spawnImpl ?? spawn;
      let child: ChildProcess;
      try {
        child = spawnFn(bin, spawnConfig.args, {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          env: spawnConfig.env,
        });
      } catch (err) {
        spawnConfig.cleanup();
        throw err;
      }

      if (generation !== streamerGeneration) {
        try { child.kill(); } catch {}
        spawnConfig.cleanup();
        throw new Error("Streamer startup cancelled");
      }

      streamerProcess = child;
      streamerCredCleanup = spawnConfig.cleanup;

      const redactOutput = (line: string): string =>
        turnCreds?.password ? line.split(turnCreds.password).join(REDACTED) : line;

      let earlyFailure: Error | null = null;

      child.on("error", (err) => {
        console.error(`${LOG_PREFIX} [streamer] spawn error: ${err.message}`);
        earlyFailure ??= err;
        spawnConfig.cleanup();
        if (streamerProcess === child) {
          streamerProcess = null;
          streamerCredCleanup = null;
          if (streamerState === "ready") {
            streamerState = "idle";
          }
        }
      });
      child.stdout?.on("data", (d: Buffer) => {
        for (const line of d.toString().trim().split("\n")) console.error(`${LOG_PREFIX} [streamer] ${redactOutput(line)}`);
      });
      child.stderr?.on("data", (d: Buffer) => {
        for (const line of d.toString().trim().split("\n")) console.error(`${LOG_PREFIX} [streamer] ${redactOutput(line)}`);
      });
      child.on("exit", (code) => {
        console.error(`${LOG_PREFIX} [streamer] exited with code ${code}`);
        earlyFailure ??= new Error(`Streamer exited prematurely with code ${code}`);
        spawnConfig.cleanup();
        if (streamerProcess === child) {
          streamerProcess = null;
          streamerCredCleanup = null;
          if (streamerState === "ready") {
            streamerState = "idle";
          }
        }
      });

      const healthTimeoutMs = options?.healthTimeoutMs ?? 10000;
      const healthPollIntervalMs = options?.healthPollIntervalMs ?? 300;
      const deadline = Date.now() + healthTimeoutMs;

      try {
        while (Date.now() < deadline) {
          assertNotCancelled();
          if (earlyFailure) throw earlyFailure;
          await new Promise((r) => setTimeout(r, healthPollIntervalMs));
          assertNotCancelled();
          if (earlyFailure) throw earlyFailure;
          try {
            const resp = await fetch(`${STREAMER_API_BASE}/health`, { signal: AbortSignal.timeout(2000) });
            assertNotCancelled();
            if (earlyFailure) throw earlyFailure;
            if (resp.ok) {
              streamerState = "ready";
              streamerError = null;
              streamerErrorCode = null;
              streamerDownloadedBytes = null;
              streamerTotalBytes = null;
              console.error(`${LOG_PREFIX} Streamer ready at port ${STREAMER_PORT}`);
              return;
            }
          } catch (err) {
            if (err instanceof Error && (err.message === "Streamer startup cancelled" || err === earlyFailure)) {
              throw err;
            }
          }
        }
        assertNotCancelled();
        if (earlyFailure) throw earlyFailure;
        throw new Error(
          `Streamer did not become healthy in ${healthTimeoutMs === 10000 ? "10s" : `${healthTimeoutMs}ms`}`,
        );
      } catch (err) {
        try { child.kill(); } catch {}
        spawnConfig.cleanup();
        if (streamerProcess === child) {
          streamerProcess = null;
          streamerCredCleanup = null;
        }
        throw err;
      }
    } catch (err) {
      if (generation === streamerGeneration) {
        streamerState = "error";
        streamerError = err instanceof Error ? err.message : String(err);
        const code = classifyHubErrorCode(err);
        streamerErrorCode = code !== "internal" ? code : null;
        streamerDownloadedBytes = null;
        streamerTotalBytes = null;
      }
      throw err;
    }
  })().finally(() => {
    if (streamerStartPromise === startPromise) {
      streamerStartPromise = null;
    }
  });

  streamerStartPromise = startPromise;
  return startPromise;
}

export function prepareStreamer(options?: EnsureStreamerOptions): StreamerStatus {
  const current = getStreamerStatus();
  if (current.state === "ready" || current.state === "downloading" || current.state === "starting") {
    return current;
  }
  ensureStreamer(options).catch(() => {
    // Error is recorded in streamerState / streamerError for status polling.
  });
  return getStreamerStatus();
}

async function streamerCommand(path: string, body?: unknown): Promise<unknown> {
  const url = `${STREAMER_API_BASE}${path}`;
  const opts: RequestInit = {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(15000),
  };
  const resp = await fetch(url, opts);
  const text = await resp.text();
  if (!resp.ok) throw new Error(`Streamer ${path} failed (${resp.status}): ${text}`);
  try { return JSON.parse(text); } catch { return { output: text }; }
}

export function stopStreamer(): void {
  streamerGeneration += 1;
  streamerStartPromise = null;
  if (streamerProcess && !streamerProcess.killed) {
    console.error(`${LOG_PREFIX} Stopping streamer`);
    try { streamerProcess.kill(); } catch {}
    streamerProcess = null;
  }
  streamerCredCleanup?.();
  streamerCredCleanup = null;
  streamerState = "idle";
  streamerError = null;
  streamerErrorCode = null;
  streamerDownloadedBytes = null;
  streamerTotalBytes = null;
}

// ---------------------------------------------------------------------------
// Build clip registrations
// ---------------------------------------------------------------------------

const BROWSER_COMMANDS = COMMANDS.filter((c) => c.group !== "site");

export const STREAM_COMMANDS = [
  {
    name: "stream.status",
    description: "Check streamer readiness status and optionally start provisioning the streaming service",
    inputSchema: JSON.stringify({
      type: "object",
      properties: {
        prepare: { type: "boolean", description: "If true, start downloading/starting the streaming service when idle" },
      },
      additionalProperties: true,
    }),
  },
  {
    name: "stream.start",
    description: "Start remote viewing: creates a WebRTC peer and returns offer SDP + ICE candidates",
    inputSchema: JSON.stringify({
      type: "object",
      properties: {
        tab: { type: "string", description: "Optional short tab ID to stream" },
      },
      additionalProperties: true,
    }),
  },
  {
    name: "stream.answer",
    description: "Complete WebRTC connection: accepts answer SDP + ICE candidates, starts video streaming",
    inputSchema: JSON.stringify({
      type: "object",
      properties: {
        answer_sdp: { type: "string", description: "Answer SDP from the remote peer" },
        candidates: {
          type: "array",
          items: {
            type: "object",
            properties: { candidate: { type: "string" }, sdpMLineIndex: { type: "number" } },
            required: ["candidate", "sdpMLineIndex"],
          },
          description: "ICE candidates from the remote peer",
        },
      },
      required: ["answer_sdp"],
      additionalProperties: true,
    }),
  },
  {
    name: "stream.close",
    description: "Stop remote viewing and close the WebRTC peer",
    inputSchema: JSON.stringify({ type: "object", properties: {}, additionalProperties: true }),
  },
  {
    name: "stream.switch",
    description: "Switch the streaming tab: tell the streamer to connect to a different tab's CDP WebSocket",
    inputSchema: JSON.stringify({
      type: "object",
      properties: {
        tab: { type: "string", description: "Short tab ID to switch streaming to" },
      },
      required: ["tab"],
      additionalProperties: true,
    }),
  },
];

const BROWSER_COMMAND_NAMES = [
  ...BROWSER_COMMANDS.map((c) => c.method),
  "stream.status",
  "stream.start",
  "stream.answer",
  "stream.close",
  "stream.switch",
];

function buildClipRegistrations() {
  const browserCommands = [
    ...BROWSER_COMMANDS.map((cmd) => ({
      name: cmd.method,
      description: cmd.description,
      input: commandToJsonSchema(cmd),
      output: JSON.stringify({ type: "object", additionalProperties: true }),
    })),
    ...STREAM_COMMANDS.map((cmd) => ({
      name: cmd.name,
      description: cmd.description,
      input: cmd.inputSchema,
      output: JSON.stringify({ type: "object", additionalProperties: true }),
    })),
  ];

  const browserClip = create(ClipRegistrationSchema, {
    alias: BROWSER_CLIP_ALIAS,
    package: BROWSER_CLIP_PACKAGE,
    version: CLIP_VERSION,
    domain: BROWSER_CLIP_DOMAIN,
    commands: browserCommands,
    hasWeb: true,
    dependencies: [],
    // Only claim token protection when the operator actually configured one —
    // the Hub forwards whatever the caller sent and never verifies it itself.
    tokenProtected: expectedClipToken() !== null,
  });

  return { browserClip };
}

// ---------------------------------------------------------------------------
// Input/output encoding
// ---------------------------------------------------------------------------

type InputObject = Record<string, unknown>;

function decodeInput(data: Uint8Array | undefined): InputObject {
  if (!data || data.length === 0) return {};
  let raw = textDecoder.decode(data).trim();
  if (!raw) return {};
  raw = raw.replace(
    /"(?:[^"\\]|\\.)*"|\d{16,}/g,
    (m) => m.startsWith('"') ? m : `"${m}"`,
  );
  try { return JSON.parse(raw) as InputObject; }
  catch { throw new Error("Invoke input must be valid JSON"); }
}

function encodeOutput(value: unknown): Uint8Array {
  return textEncoder.encode(JSON.stringify(value ?? {}));
}

// ---------------------------------------------------------------------------
// Clip Data file I/O
// ---------------------------------------------------------------------------

export interface DataCommandEntry {
  name: string;
  path: string;
  type: "directory" | "file";
  size: number;
  mime: string;
}

export interface DataCommandStat {
  size: number;
  mime: string;
  modified: string;
}

export interface DataCommandResult {
  content?: Uint8Array;
  uri?: string;
  entries?: DataCommandEntry[];
  stat?: DataCommandStat;
}

async function clipDataDir(clipName: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  // This daemon only registers the browser clip, so any other alias is a
  // caller-supplied attempt to reach a sibling clip's data directory.
  const alias = sanitizeClipName(clipName);
  if (alias !== BROWSER_CLIP_ALIAS) {
    throw new Error(`Unknown clip: ${alias}`);
  }
  return resolveWithinRootAsync(getPinixDataRoot(env), alias);
}

function guessMime(name: string): string {
  const ext = extname(name).toLowerCase();
  const map: Record<string, string> = {
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
    ".webp": "image/webp", ".svg": "image/svg+xml", ".json": "application/json",
    ".txt": "text/plain", ".html": "text/html", ".css": "text/css", ".js": "application/javascript",
    ".pdf": "application/pdf", ".mp4": "video/mp4", ".mp3": "audio/mpeg", ".wav": "audio/wav",
  };
  return map[ext] || "application/octet-stream";
}

const DIRECTORY_SCAN_CONCURRENCY = 32;
const CLIP_BYTES_CACHE_TTL_MS = 5_000;

interface ClipBytesCacheEntry {
  bytes: number;
  reconciledAt: number;
}

const clipBytesCache = new Map<string, ClipBytesCacheEntry>();

async function computeDirectoryBytes(dirPath: string): Promise<number> {
  const queue: Array<{ type: "dir" | "file"; path: string }> = [{ type: "dir", path: dirPath }];
  let queueHead = 0;
  let total = 0;
  let active = 0;
  let firstError: unknown = null;
  let doneResolve!: () => void;
  const done = new Promise<void>((resolveDone) => { doneResolve = resolveDone; });

  const schedule = () => {
    while (!firstError && active < DIRECTORY_SCAN_CONCURRENCY && queueHead < queue.length) {
      const item = queue[queueHead++];
      active++;
      void (async () => {
        try {
          if (item.type === "dir") {
            let entries;
            try {
              entries = await readdirAsync(item.path, { withFileTypes: true });
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
              throw err;
            }
            for (const entry of entries) {
              if (entry.isSymbolicLink()) continue;
              const entryPath = join(item.path, entry.name);
              if (entry.isDirectory()) {
                queue.push({ type: "dir", path: entryPath });
              } else if (entry.isFile()) {
                queue.push({ type: "file", path: entryPath });
              }
            }
          } else {
            try {
              const info = await lstatAsync(item.path);
              if (info.isFile()) total += info.size;
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
            }
          }
        } catch (err) {
          if (firstError === null) firstError = err;
        } finally {
          active--;
          if (!firstError && queueHead < queue.length) {
            schedule();
          } else if (active === 0) {
            doneResolve();
          }
        }
      })();
    }
    if (active === 0) {
      doneResolve();
    }
  };

  schedule();
  await done;
  if (firstError !== null) throw firstError;
  return total;
}

const clipWriteChains = new Map<string, Promise<void>>();

async function withClipWriteLock<T>(clipDir: string, fn: () => Promise<T>): Promise<T> {
  const prev = clipWriteChains.get(clipDir) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolveLock) => { release = resolveLock; });
  const next = prev.then(() => gate, () => gate);
  clipWriteChains.set(clipDir, next);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (clipWriteChains.get(clipDir) === next) {
      clipWriteChains.delete(clipDir);
    }
  }
}

function isStateSnapshotsRelPath(relPath: string): boolean {
  const normalized = relPath.split(sep).join("/").replace(/\\/g, "/");
  return normalized === "state-snapshots" || normalized.startsWith("state-snapshots/");
}

async function isBlockedStateSnapshotsPath(dataDir: string, fullPath: string): Promise<boolean> {
  if (isStateSnapshotsRelPath(relative(dataDir, fullPath))) {
    return true;
  }
  let realRoot: string;
  try {
    realRoot = await realpathAsync(dataDir);
  } catch {
    return false;
  }
  let existing = fullPath;
  const tailSegments: string[] = [];
  for (;;) {
    try {
      const realExisting = await realpathAsync(existing);
      const canonicalFull = tailSegments.length > 0
        ? join(realExisting, ...tailSegments.reverse())
        : realExisting;
      return isStateSnapshotsRelPath(relative(realRoot, canonicalFull));
    } catch {
      const parent = dirname(existing);
      if (parent === existing) return false;
      tailSegments.push(existing.slice(parent.length).replace(/^[/\\]+/, ""));
      existing = parent;
    }
  }
}

export async function handleDataCommand(
  cmd: DataCommand,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DataCommandResult> {
  const clipName = cmd.clipName?.trim() || "";
  const operation = cmd.operation?.trim().toLowerCase() || "";
  const dataPath = cmd.path?.trim() || "";

  if (!clipName) throw new Error("clip_name is required");
  if (!operation) throw new Error("operation is required");
  if (operation !== "list" && !dataPath) throw new Error("path is required");

  // `resolveWithinRootAsync` is the single source of truth for containment
  // (lexical + symlink); no second, weaker path check.
  const dataDir = await clipDataDir(clipName, env);
  const fullPath = dataPath ? await resolveWithinRootAsync(dataDir, dataPath) : dataDir;
  if (await isBlockedStateSnapshotsPath(dataDir, fullPath)) {
    throw new Error("Access to state-snapshots via Hub DataCommand is forbidden");
  }
  const maxFileBytes = getMaxDataFileBytes(env);

  switch (operation) {
    case "read": {
      const info = await statAsync(fullPath);
      if (info.size > maxFileBytes) {
        throw new Error(
          `Data file too large to read (${info.size} bytes exceeds limit of ${maxFileBytes} bytes)`,
        );
      }
      const content = await readFileAsync(fullPath);
      return { content: new Uint8Array(content.buffer, content.byteOffset, content.byteLength) };
    }
    case "write": {
      const content = cmd.content ?? new Uint8Array(0);
      if (content.byteLength > maxFileBytes) {
        throw new Error(
          `Data payload too large (${content.byteLength} bytes exceeds limit of ${maxFileBytes} bytes)`,
        );
      }
      const maxClipBytes = getMaxClipDataBytes(env);
      await withClipWriteLock(dataDir, async () => {
        let existingBytes = 0;
        try {
          const existingStat = await lstatAsync(fullPath);
          if (existingStat.isFile()) {
            existingBytes = existingStat.size;
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }

        const cached = clipBytesCache.get(dataDir);
        const now = Date.now();
        const needsReconcile =
          !cached ||
          now - cached.reconciledAt >= CLIP_BYTES_CACHE_TTL_MS ||
          cached.bytes >= maxClipBytes - maxFileBytes ||
          Math.max(0, cached.bytes - existingBytes) + content.byteLength > maxClipBytes;

        let currentClipBytes: number;
        let reconciledAt: number;
        if (needsReconcile) {
          currentClipBytes = await computeDirectoryBytes(dataDir);
          reconciledAt = Date.now();
        } else {
          currentClipBytes = cached.bytes;
          reconciledAt = cached.reconciledAt;
        }

        const projectedClipBytes = Math.max(0, currentClipBytes - existingBytes) + content.byteLength;
        if (projectedClipBytes > maxClipBytes) {
          clipBytesCache.set(dataDir, { bytes: currentClipBytes, reconciledAt });
          throw new Error(
            `Clip data quota exceeded (${projectedClipBytes} bytes would exceed limit of ${maxClipBytes} bytes)`,
          );
        }

        try {
          await mkdirAsync(dirname(fullPath), { recursive: true });
          await writeFileAsync(fullPath, content);
        } catch (err) {
          clipBytesCache.delete(dataDir);
          throw err;
        }
        clipBytesCache.set(dataDir, { bytes: projectedClipBytes, reconciledAt });
      });
      return { uri: `pinix://${clipName}/${dataPath}` };
    }
    case "list": {
      await mkdirAsync(fullPath, { recursive: true });
      const dirEntries = await readdirAsync(fullPath, { withFileTypes: true });
      const maybeEntries = await Promise.all(
        dirEntries.map(async (e): Promise<DataCommandEntry | null> => {
          const entryFullPath = join(fullPath, e.name);
          if (await isBlockedStateSnapshotsPath(dataDir, entryFullPath)) {
            return null;
          }
          const entryPath = dataPath ? `${dataPath}/${e.name}` : e.name;
          let size = 0;
          try { size = (await statAsync(entryFullPath)).size; } catch {}
          return {
            name: e.name,
            path: `pinix://${clipName}/${entryPath}`,
            type: e.isDirectory() ? "directory" : "file",
            size,
            mime: e.isDirectory() ? "" : guessMime(e.name),
          };
        }),
      );
      const entries = maybeEntries.filter((entry): entry is DataCommandEntry => entry !== null);
      return { entries };
    }
    case "delete": {
      await withClipWriteLock(dataDir, async () => {
        let deletedBytes = 0;
        try {
          const info = await lstatAsync(fullPath);
          if (info.isFile()) {
            deletedBytes = info.size;
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
            clipBytesCache.delete(dataDir);
            throw err;
          }
        }
        try {
          await unlinkAsync(fullPath);
        } catch (err) {
          clipBytesCache.delete(dataDir);
          throw err;
        }
        const cached = clipBytesCache.get(dataDir);
        if (cached) {
          clipBytesCache.set(dataDir, {
            bytes: Math.max(0, cached.bytes - deletedBytes),
            reconciledAt: cached.reconciledAt,
          });
        }
      });
      return { uri: `pinix://${clipName}/${dataPath}` };
    }
    case "stat": {
      const info = await statAsync(fullPath);
      return {
        stat: { size: info.size, mime: guessMime(dataPath), modified: info.mtime.toISOString() },
      };
    }
    default:
      throw new Error(`Unsupported data operation: ${operation}`);
  }
}

// ---------------------------------------------------------------------------
// AsyncMessageQueue
// ---------------------------------------------------------------------------

class AsyncMessageQueue<T> implements AsyncIterable<T>, AsyncIterator<T> {
  private readonly values: T[] = [];
  private readonly waiters: Array<{ resolve: (r: IteratorResult<T>) => void; reject: (e: unknown) => void }> = [];
  private closed = false;
  private failed: Error | null = null;

  get isClosed(): boolean {
    return this.closed;
  }

  push(value: T): void {
    if (this.closed) throw new Error("queue is closed");
    if (this.failed) throw this.failed;
    const w = this.waiters.shift();
    if (w) { w.resolve({ done: false, value }); return; }
    this.values.push(value);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length) this.waiters.shift()!.resolve({ done: true, value: undefined as never });
  }

  fail(error: unknown): void {
    if (this.failed) return;
    this.failed = error instanceof Error ? error : new Error(String(error));
    while (this.waiters.length) this.waiters.shift()!.reject(this.failed);
  }

  next(): Promise<IteratorResult<T>> {
    if (this.values.length) return Promise.resolve({ done: false, value: this.values.shift()! });
    if (this.failed) return Promise.reject(this.failed);
    if (this.closed) return Promise.resolve({ done: true, value: undefined as never });
    return new Promise((resolve, reject) => { this.waiters.push({ resolve, reject }); });
  }

  return(): Promise<IteratorResult<T>> { this.close(); return Promise.resolve({ done: true, value: undefined as never }); }
  throw(e?: unknown): Promise<IteratorResult<T>> { this.fail(e ?? new Error("aborted")); return Promise.reject(this.failed); }
  [Symbol.asyncIterator](): AsyncIterator<T> { return this; }
}

// ---------------------------------------------------------------------------
// ProviderStream bridge
// ---------------------------------------------------------------------------

interface ProviderClient {
  providerStream(request: AsyncIterable<ProviderMessage>, options?: CallOptions): AsyncIterable<HubMessage>;
}

export interface HubBridgeOptions {
  hubUrl: string;
  hubToken?: string;
  cdp: CdpConnection;
  /** Disable automatic download of the `bb-viewer` streamer binary. */
  noStreamerDownload?: boolean;
  /** Optional domain allowlist enforced on navigation and sub-resource fetches. */
  allowedDomains?: readonly string[];
  /** Per-process CSPRNG nonce when `--content-boundaries` is enabled. */
  contentBoundaryNonce?: string;
}

/**
 * Translate Hub clip JSON-schema field names into the daemon `Request`
 * fields. Most commands already use matching names; this handles the few
 * commands whose published schema uses a shorter alias.
 */
export function mapBrowserCommandInput(
  method: string,
  input: InputObject,
): Record<string, unknown> {
  const mapped: Record<string, unknown> = { ...input };
  if (method === "network" && mapped.httpMethod === undefined && mapped.method !== undefined) {
    mapped.httpMethod = mapped.method;
  }
  if (method === "trace") {
    if (mapped.traceType === undefined && mapped.type !== undefined) {
      mapped.traceType = mapped.type;
    }
    delete mapped.type;
  }
  if (method === "find") {
    // The generated find schema exposes short names; the daemon reads the
    // find* request fields. query/limit/nth already match Request directly.
    const aliases: Array<[string, string]> = [
      ["kind", "findKind"],
      ["name", "findName"],
      ["exact", "findExact"],
      ["action", "findAction"],
      ["actionArgs", "findActionArgs"],
    ];
    for (const [from, to] of aliases) {
      if (mapped[from] !== undefined) {
        mapped[to] = mapped[from];
        delete mapped[from];
      }
    }
  }
  return mapped;
}

export class HubBridge {
  private abortController: AbortController | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private readonly hubUrl: string;
  private readonly hubToken: string | undefined;
  private readonly cdp: CdpConnection;
  private readonly noStreamerDownload: boolean;
  private readonly allowedDomains?: readonly string[];
  private readonly contentBoundaryNonce?: string;

  constructor(options: HubBridgeOptions) {
    this.hubUrl = options.hubUrl;
    this.hubToken = options.hubToken;
    this.cdp = options.cdp;
    this.noStreamerDownload = options.noStreamerDownload ?? false;
    this.allowedDomains = options.allowedDomains;
    this.contentBoundaryNonce = options.contentBoundaryNonce;
    activeHubUrl = options.hubUrl;
  }

  start(): void { this.connect(); }

  stop(): void {
    this.stopped = true;
    this.clearReconnect();
    this.abortController?.abort();
    stopStreamer();
  }

  private connect(): void {
    if (this.stopped) return;
    this.runStream().catch((err) => {
      if (this.stopped) return;
      console.error(`${LOG_PREFIX} Stream error: ${err instanceof Error ? err.message : err}`);
      this.scheduleReconnect();
    });
  }

  private createProviderClient(): ProviderClient {
    // createGrpcTransport speaks HTTP/2 internally; httpVersion is not part of
// its options type. Bound incoming message size so oversized Hub frames are
    // rejected at the transport layer before buffering in JS.
    const transport = createGrpcTransport({
      baseUrl: this.hubUrl,
      readMaxBytes: getGrpcReadMaxBytes(),
    });
    return createClient(HubService, transport) as unknown as ProviderClient;
  }

  private async runStream(): Promise<void> {
    console.error(`${LOG_PREFIX} Connecting to ${this.hubUrl}`);
    const client = this.createProviderClient();

    const ac = new AbortController();
    this.abortController = ac;

    const queue = new AsyncMessageQueue<ProviderMessage>();
    const heartbeat = setInterval(() => {
      if (ac.signal.aborted) return;
      try {
        queue.push(create(ProviderMessageSchema, {
          payload: { case: "ping", value: create(HeartbeatSchema, { sentAtUnixMs: BigInt(Date.now()) }) },
        }));
      } catch {}
    }, HEARTBEAT_INTERVAL_MS);

    let registerAccepted = false;
    const registerTimeout = setTimeout(() => {
      if (registerAccepted || ac.signal.aborted) return;
      ac.abort();
    }, REGISTER_TIMEOUT_MS);

    try {
      const callOpts = this.getCallOptions(ac.signal);
      const stream = client.providerStream(queue, callOpts);

      // Send register message — only the browser clip (site adapters
      // have been migrated to standalone Bun Clips).
      const { browserClip } = buildClipRegistrations();
      queue.push(create(ProviderMessageSchema, {
        payload: {
          case: "register",
          value: create(RegisterRequestSchema, {
            providerName: PROVIDER_NAME,
            clips: [browserClip],
          }),
        },
      }));

      for await (const msg of stream) {
        if (ac.signal.aborted && this.stopped) return;
        switch (msg.payload.case) {
          case "registerResponse": {
            clearTimeout(registerTimeout);
            if (!msg.payload.value.accepted) {
              throw new Error(msg.payload.value.message || "Registration rejected");
            }
            registerAccepted = true;
            this.clearReconnect();
            console.error(`${LOG_PREFIX} Registered browser clip (${BROWSER_COMMAND_NAMES.length} commands) at ${this.hubUrl}`);
            break;
          }
          case "invokeCommand": {
            void this.handleInvoke(queue, msg.payload.value).catch((err) => {
              if (!this.stopped) {
                console.error(`${LOG_PREFIX} Unhandled invokeCommand error: ${err instanceof Error ? err.message : err}`);
              }
            });
            break;
          }
          case "dataCommand": {
            void this.handleData(queue, msg.payload.value).catch((err) => {
              if (!this.stopped) {
                console.error(`${LOG_PREFIX} Unhandled dataCommand error: ${err instanceof Error ? err.message : err}`);
              }
            });
            break;
          }
          case "invokeInput": break;
          case "pong": break;
          case "getClipWebCommand": {
            void this.handleGetClipWeb(queue, msg.payload.value).catch((err) => {
              if (!this.stopped) {
                console.error(`${LOG_PREFIX} Unhandled getClipWebCommand error: ${err instanceof Error ? err.message : err}`);
              }
            });
            break;
          }
          default: break;
        }
      }
      throw new Error("Provider stream closed");
    } catch (err) {
      if (this.stopped) return;
      throw err;
    } finally {
      clearInterval(heartbeat);
      clearTimeout(registerTimeout);
      queue.close();
      if (this.abortController === ac) this.abortController = null;
    }
  }

  // ---------------------------------------------------------------------------
  // Invoke handling — calls dispatchRequest() directly (no HTTP round-trip)
  // ---------------------------------------------------------------------------

  private async handleInvoke(queue: AsyncMessageQueue<ProviderMessage>, inv: InvokeCommand): Promise<void> {
    const requestId = inv.requestId?.trim();
    if (!requestId) return;

    try {
      const clipName = inv.clipName?.trim() || "";
      const command = inv.command?.trim() || "";
      const input = decodeInput(inv.input);
      let result: unknown;

      // Authorization: the Hub forwards the clip token verbatim and never
      // checks it (Pinix protocol §3.2), so this is our only gate.
      verifyClipToken(inv.clipToken);
      assertHubCommandAllowed(command);

      // stream.* commands → streamer sidecar (Protocol 2: /command)
      // Streamer returns {result: {...}} — unwrap to pass the inner result to Hub.
      if (clipName === BROWSER_CLIP_ALIAS && command === "stream.status") {
        const shouldPrepare = Boolean((input as Record<string, unknown>).prepare);
        result = shouldPrepare
          ? prepareStreamer({ noStreamerDownload: this.noStreamerDownload })
          : getStreamerStatus();
      } else if (clipName === BROWSER_CLIP_ALIAS && command === "stream.start") {
        await ensureStreamer({ noStreamerDownload: this.noStreamerDownload });
        const { cdpUrl, tab } = await this.resolveStreamStartTarget(input);
        const resp = await streamerCommand("/command", {
          method: "connect",
          params: { cdpUrl },
        }) as any;
        const unwrapped = resp?.result ?? resp;
        result = tab && unwrapped && typeof unwrapped === "object"
          ? { ...unwrapped, tab }
          : unwrapped;
      } else if (clipName === BROWSER_CLIP_ALIAS && command === "stream.answer") {
        const resp = await streamerCommand("/command", {
          method: "answer",
          params: input,
        }) as any;
        result = resp?.result ?? resp;
      } else if (clipName === BROWSER_CLIP_ALIAS && command === "stream.close") {
        if (!streamerProcess || streamerProcess.killed) {
          result = { ok: true };
        } else {
          try {
            const resp = await streamerCommand("/command", {
              method: "stop",
            }) as any;
            result = resp?.result ?? resp;
          } catch {
            result = { ok: true };
          }
        }
      } else if (clipName === BROWSER_CLIP_ALIAS && command === "stream.switch") {
        const tabRef = (input as Record<string, unknown>).tab;
        if (!tabRef) throw new Error("Missing tab parameter");
        const cdpUrl = await this.getTabCdpUrl(String(tabRef));
        const resp = await streamerCommand("/command", {
          method: "switch",
          params: { cdpUrl },
        }) as any;
        result = resp?.result ?? resp;
      } else if (clipName === BROWSER_CLIP_ALIAS) {
        // Browser commands — dispatch directly via CDP (no HTTP round-trip!)
        result = await this.executeBrowserCommand(command, input);
      } else {
        throw new Error(`Unknown clip: ${clipName}`);
      }

      this.send(queue, requestId, encodeOutput(result), undefined);
    } catch (err) {
      this.send(queue, requestId, undefined, err);
    }
  }

  /**
   * Ensure CDP is connected before serving a Hub request. When the reconnect
   * window expires, enrich the thrown error with `describeUnavailable()` so
   * remote callers see the real disconnect reason and recovery guidance.
   */
  private async ensureCdpConnected(): Promise<void> {
    if (this.cdp.connected) return;
    try {
      await this.cdp.waitForCommandWindow();
    } catch {
      const unavailable = this.cdp.describeUnavailable();
      const parts = [`Chrome not connected (CDP at ${unavailable.context})`];
      if (unavailable.hint) parts.push(unavailable.hint);
      if (unavailable.launchCommand) parts.push(`Launch: ${unavailable.launchCommand}`);
      throw new DaemonError(parts.join("\n"), "chrome_disconnected");
    }
  }

  /**
   * Resolve the target tab CDP URL and short tab ID for stream.start.
   * Uses the requested tab when it exists, falling back to the current open
   * page target if the requested tab has closed. Throws `tab_not_found` when
   * no page target exists.
   */
  private async resolveStreamStartTarget(input: InputObject): Promise<{ cdpUrl: string; tab?: string }> {
    const rawTab = input.tab;
    const tabRef = rawTab !== undefined && rawTab !== null ? String(rawTab).trim() : "";
    if (tabRef) {
      try {
        return await this.getTabTarget(tabRef);
      } catch (err) {
        if (classifyHubErrorCode(err) !== "tab_not_found") {
          throw err;
        }
        // Requested tab closed — fall back to the current open page target.
      }
    }
    return this.getCurrentTabTarget();
  }

  /**
   * Resolve the target tab CDP URL for stream.start.
   * Uses the requested tab when it exists, falling back to the current tab otherwise.
   */
  private async resolveStreamStartCdpUrl(input: InputObject): Promise<string> {
    const target = await this.resolveStreamStartTarget(input);
    return target.cdpUrl;
  }

  private async getCurrentTabTarget(): Promise<{ cdpUrl: string; tab: string }> {
    await this.ensureCdpConnected();
    const targets = await this.cdp.getTargets();
    const current = this.cdp.currentTargetId
      ? targets.find((t) => t.id === this.cdp.currentTargetId && t.type === "page")
      : undefined;
    const page = current ?? targets.find((t) => t.type === "page");
    if (!page) throw new DaemonError("No page target found for streamer", "tab_not_found");
    const shortId = this.cdp.tabManager?.getShortId?.(page.id) ?? page.id;
    return {
      cdpUrl: `ws://${this.cdp.host}:${this.cdp.port}/devtools/page/${page.id}`,
      tab: shortId,
    };
  }

  /**
   * Build the CDP WebSocket URL for the current (or first) page target.
   * Used by stream.start to tell the streamer which tab to connect to.
   */
  private async getCurrentTabCdpUrl(): Promise<string> {
    const target = await this.getCurrentTabTarget();
    return target.cdpUrl;
  }

  private async getTabTarget(tabRef: string): Promise<{ cdpUrl: string; tab: string }> {
    await this.ensureCdpConnected();
    // Resolve short ID to full target ID
    const resolvedId = this.cdp.tabManager.resolveShortId(tabRef);
    const targetId = resolvedId || tabRef;
    const targets = await this.cdp.getTargets();
    const page = targets.find((t) => t.id === targetId && t.type === "page");
    if (!page) throw new DaemonError(`Tab not found: ${tabRef}`, "tab_not_found");
    const shortId = this.cdp.tabManager?.getShortId?.(page.id) ?? tabRef;
    return {
      cdpUrl: `ws://${this.cdp.host}:${this.cdp.port}/devtools/page/${page.id}`,
      tab: shortId,
    };
  }

  /**
   * Resolve a short tab ID to a CDP WebSocket URL.
   * Used by stream.switch to tell the streamer which tab to connect to.
   */
  private async getTabCdpUrl(tabRef: string): Promise<string> {
    const target = await this.getTabTarget(tabRef);
    return target.cdpUrl;
  }

  /**
   * Execute a browser command by calling dispatchRequest() directly.
   * This is the key improvement over the standalone provider which
   * had to HTTP POST to the daemon.
   */
  private async executeBrowserCommand(cmdName: string, input: InputObject): Promise<unknown> {
    const cmd = BROWSER_COMMANDS.find((c) => c.method === cmdName);
    if (!cmd) throw new Error(`Unknown browser command: ${cmdName}`);

    // Wait for CDP to be ready
    await this.ensureCdpConnected();

    const { tab, ...rest } = input;
    const mapped = mapBrowserCommandInput(cmd.method, rest);
    const request: Request = {
      ...mapped,
      ...(tab !== undefined ? { tabId: tab } : {}),
      method: cmd.method as Request["method"],
    } as Request;

    const response = await dispatchRequest(this.cdp, request, {
      source: "hub",
      allowedDomains: this.allowedDomains,
      contentBoundaryNonce: this.contentBoundaryNonce,
    });
    if (response.error) throw new Error(response.error.message || "Command failed");
    return response.result ?? {};
  }



  // ---------------------------------------------------------------------------
  // Data handling
  // ---------------------------------------------------------------------------

  private async handleData(queue: AsyncMessageQueue<ProviderMessage>, cmd: DataCommand): Promise<void> {
    const requestId = cmd.requestId?.trim();
    if (!requestId) return;

    try {
      // DataCommand has no clip_token field in the 0.2.0 protocol, so the
      // token cannot be verified on this path. When one is configured this
      // fails with a diagnosable error; otherwise data I/O proceeds as usual.
      assertDataCommandTokenUnsupported();
      const result = await handleDataCommand(cmd);
      this.sendDataResult(queue, requestId, result, undefined);
    } catch (err) {
      this.sendDataResult(queue, requestId, undefined, err);
    }
  }

  // ---------------------------------------------------------------------------
  // GetClipWeb handling — serve files from web/ directory
  // ---------------------------------------------------------------------------

  private readWebFile(fullPath: string): Promise<Buffer> {
    return readFileAsync(fullPath);
  }

  private isClosedQueueError(err: unknown): boolean {
    return err instanceof Error && err.message === "queue is closed";
  }

  private safePush(queue: AsyncMessageQueue<ProviderMessage>, message: ProviderMessage): boolean {
    if (queue.isClosed) return false;
    try {
      queue.push(message);
      return true;
    } catch (err) {
      if (this.isClosedQueueError(err)) return false;
      if (!this.stopped) {
        console.error(`${LOG_PREFIX} Failed to push message: ${err instanceof Error ? err.message : err}`);
      }
      return false;
    }
  }

  private async handleGetClipWeb(queue: AsyncMessageQueue<ProviderMessage>, cmd: GetClipWebCommand): Promise<void> {
    const requestId = cmd.requestId?.trim();
    if (!requestId) return;

    // No token gate here on purpose: pinix.v2.GetClipWebCommand carries no
    // clip_token field, so there is nothing to compare against (unlike invoke
    // and data commands). What this can serve is only the static UI bundled in
    // web/ — no clip data, no per-user state — and the path is confined by
    // resolveWithinRoot below.
    try {
      let filePath = cmd.path?.trim() || "";
      if (!filePath || filePath === "/" || filePath === "index.html") filePath = "view.html";
      if (filePath.startsWith("/")) filePath = filePath.slice(1);

      if (filePath.includes("..") || filePath.startsWith("/")) {
        throw new Error("Invalid path");
      }

      // Resolve web/ directory relative to this file
      const currentDir = dirname(fileURLToPath(import.meta.url));
      // Dev: packages/daemon/src/ -> ../../../web
      // Built (package): packages/daemon/dist/ -> ../../../web
      // Release bundle: dist/ -> ../web
      const webDirCandidates = [
        resolve(currentDir, "../../../web"),
        resolve(currentDir, "../../web"),
        resolve(currentDir, "../web"),
      ];
      let webDir: string | null = null;
      for (const candidate of webDirCandidates) {
        try {
          await accessAsync(candidate);
          webDir = candidate;
          break;
        } catch {
          // try next candidate
        }
      }
      if (!webDir) throw new Error("web directory not found");

      const fullPath = await resolveWithinRootAsync(webDir, filePath);

      const content = await this.readWebFile(fullPath);
      if (queue.isClosed) return;

      const ext = extname(filePath).toLowerCase();
      const MIME_MAP: Record<string, string> = {
        ".html": "text/html; charset=utf-8",
        ".js": "application/javascript; charset=utf-8",
        ".mjs": "application/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".json": "application/json; charset=utf-8",
        ".svg": "image/svg+xml",
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".gif": "image/gif",
        ".webp": "image/webp",
        ".ico": "image/x-icon",
        ".woff": "font/woff",
        ".woff2": "font/woff2",
        ".ttf": "font/ttf",
      };
      const contentType = MIME_MAP[ext] || "application/octet-stream";
      const etag = `"${content.length.toString(16)}"`;

      if (cmd.ifNoneMatch && cmd.ifNoneMatch === etag) {
        this.safePush(queue, create(ProviderMessageSchema, {
          payload: {
            case: "getClipWebResult",
            value: {
              requestId,
              notModified: true,
              etag,
              totalSize: BigInt(content.length),
            },
          },
        }));
        return;
      }

      const rawOffset = cmd.offset ?? 0n;
      const rawLength = cmd.length ?? 0n;
      if (
        typeof rawOffset !== "bigint" ||
        typeof rawLength !== "bigint" ||
        rawOffset < 0n ||
        rawLength < 0n ||
        rawOffset > BigInt(Number.MAX_SAFE_INTEGER) ||
        rawLength > BigInt(Number.MAX_SAFE_INTEGER)
      ) {
        throw new Error("Invalid byte range");
      }
      const offset = Number(rawOffset);
      const length = Number(rawLength);
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        !Number.isSafeInteger(length) ||
        length < 0
      ) {
        throw new Error("Invalid byte range");
      }
      let slice: Uint8Array;
      if (offset >= content.length) {
        slice = new Uint8Array(0);
      } else {
        const end = length > 0 ? Math.min(offset + length, content.length) : content.length;
        slice = content.subarray(offset, end);
      }

      this.safePush(queue, create(ProviderMessageSchema, {
        payload: {
          case: "getClipWebResult",
          value: {
            requestId,
            content: slice,
            contentType,
            etag,
            totalSize: BigInt(content.length),
          },
        },
      }));
    } catch (err) {
      if (queue.isClosed || this.isClosedQueueError(err)) return;
      const message = err instanceof Error ? err.message : String(err);
      const code =
        message === "Invalid path" || message === "Invalid byte range"
          ? "invalid_argument"
          : "not_found";
      this.safePush(queue, create(ProviderMessageSchema, {
        payload: {
          case: "getClipWebResult",
          value: {
            requestId,
            error: { code, message },
          },
        },
      }));
    }
  }

  // ---------------------------------------------------------------------------
  // Result senders
  // ---------------------------------------------------------------------------

  private sendDataResult(
    queue: AsyncMessageQueue<ProviderMessage>,
    requestId: string,
    result: DataCommandResult | undefined,
    error: unknown,
  ): void {
    try {
      const hubError = error
        ? create(HubErrorSchema, { code: "internal", message: error instanceof Error ? error.message : String(error) })
        : undefined;
      queue.push(create(ProviderMessageSchema, {
        payload: {
          case: "dataResult",
          value: create(DataResultSchema, {
            requestId,
            content: result?.content,
            uri: result?.uri || "",
            entries: result?.entries
              ? result.entries.map((e) => create(DataEntrySchema, {
                  name: e.name,
                  path: e.path,
                  type: e.type,
                  size: BigInt(e.size),
                  mime: e.mime,
                }))
              : [],
            stat: result?.stat
              ? create(DataStatSchema, {
                  size: BigInt(result.stat.size),
                  mime: result.stat.mime,
                  modified: result.stat.modified,
                })
              : undefined,
            error: hubError,
          }),
        },
      }));
    } catch (e) {
      if (!this.stopped) console.error(`${LOG_PREFIX} Failed to send data result: ${e instanceof Error ? e.message : e}`);
    }
  }

  private send(queue: AsyncMessageQueue<ProviderMessage>, requestId: string, output: Uint8Array | undefined, error: unknown): void {
    try {
      const hubError = error
        ? create(HubErrorSchema, {
            code: classifyHubErrorCode(error),
            message: error instanceof Error ? error.message : String(error),
          })
        : undefined;
      queue.push(create(ProviderMessageSchema, {
        payload: {
          case: "invokeResult",
          value: create(InvokeResultSchema, { requestId, output, error: hubError, done: true }),
        },
      }));
    } catch (e) {
      if (!this.stopped) console.error(`${LOG_PREFIX} Failed to send result: ${e instanceof Error ? e.message : e}`);
    }
  }

  private getCallOptions(signal: AbortSignal): CallOptions {
    const token =
      this.hubToken ||
      process.env.BB_BROWSER_HUB_TOKEN?.trim() ||
      process.env.PINIX_HUB_TOKEN?.trim() ||
      process.env.PINIX_TOKEN?.trim();
    const opts: CallOptions = { signal, timeoutMs: 0 };
    if (token) opts.headers = { Authorization: `Bearer ${token}` };
    return opts;
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.stopped) return;
    console.error(`${LOG_PREFIX} Reconnecting in ${RECONNECT_DELAY_MS}ms`);
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; this.connect(); }, RECONNECT_DELAY_MS);
  }

  private clearReconnect(): void {
    if (!this.reconnectTimer) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }
}
