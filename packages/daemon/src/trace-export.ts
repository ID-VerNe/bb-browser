/**
 * Trace bundle persistence and path safety helpers.
 *
 * Exports a TraceSession into a portable `.zip` archive (using `fflate`) or
 * `.json` file on disk so traces survive daemon restarts. Binary assets
 * (per-action PNG screenshots and accessibility snapshots) are read from the
 * session's temporary spill directory rather than held in RAM.
 */

import { randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { zipSync, strToU8 } from "fflate";
import type { TraceSession } from "./tab-state.js";
import {
  isPathInside,
  resolveWithExistingAncestorAsync,
  resolveWithinRootAsync,
  type InvokeSource,
} from "./security.js";

/** Maximum cumulative spilled asset size per trace session (100 MiB). */
export const MAX_TRACE_SPILLED_BYTES = 100 * 1024 * 1024;

export function defaultArtifactDir(subdir: string): string {
  const pinixHome = process.env.PINIX_HOME || path.join(os.homedir(), ".pinix");
  return path.join(pinixHome, "data", "browser", subdir);
}

/**
 * Resolve and validate an artifact output path (trace export or video recording).
 *
 * - Always refuses writes inside `BB_BROWSER_HOME` (daemon metadata / Chrome profile).
 * - For remote Hub callers (`source === "hub"`), restricts writes strictly inside
 *   the default artifact directory under `PINIX_HOME/data/browser/<subdir>` via
 *   `resolveWithinRootAsync` so path traversal cannot write arbitrary host files.
 * - Rejects existing directories.
 */
export async function resolveSafeArtifactPath(
  rawPath: string | undefined,
  defaultSubdir: string,
  defaultFilename: string,
  source: InvokeSource = "cli",
): Promise<string> {
  const baseDir = defaultArtifactDir(defaultSubdir);
  let targetPath: string;

  if (rawPath === undefined || rawPath.trim() === "") {
    targetPath = path.join(baseDir, defaultFilename);
  } else if (source === "hub") {
    // Remote callers may only specify relative paths within the artifact root.
    if (path.isAbsolute(rawPath)) {
      throw new Error(`Absolute output paths are not allowed for remote callers: ${rawPath}`);
    }
    targetPath = await resolveWithinRootAsync(baseDir, rawPath);
  } else {
    targetPath = path.resolve(rawPath);
  }

  try {
    if ((await stat(targetPath)).isDirectory()) {
      throw new Error(`Output path is a directory: ${targetPath}`);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      throw err;
    }
  }

  const browserHome = process.env.BB_BROWSER_HOME || path.join(os.homedir(), ".bb-browser");
  const canonicalHome = await resolveWithExistingAncestorAsync(browserHome);
  const canonicalOutput = await resolveWithExistingAncestorAsync(targetPath);
  if (isPathInside(canonicalHome, canonicalOutput)) {
    throw new Error(`Refusing to write inside daemon home: ${targetPath}`);
  }

  return targetPath;
}

/**
 * Spill a single trace asset (screenshot PNG or snapshot JSON/text) to the
 * session's temporary directory on disk. Returns the relative path inside the
 * bundle (e.g. `assets/step-0001.png`), or `undefined` if spilling is disabled
 * or the byte budget is exceeded.
 */
export async function spillTraceAsset(
  session: TraceSession,
  prefix: string,
  ext: string,
  data: Buffer | string,
): Promise<string | undefined> {
  if (!session.tempDir) return undefined;
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  if (session.spilledBytes + buf.length > MAX_TRACE_SPILLED_BYTES) {
    return undefined;
  }
  const index = ++session.assetCounter;
  const filename = `${prefix}-${String(index).padStart(4, "0")}.${ext}`;
  const assetsDir = path.join(session.tempDir, "assets");
  await mkdir(assetsDir, { recursive: true });
  await writeFile(path.join(assetsDir, filename), buf);
  session.spilledBytes += buf.length;
  return `assets/${filename}`;
}

export interface TraceBundleMetadata {
  version: 1;
  exportedAt: string;
  eventCount: number;
  startSeq: number;
  screenshots: boolean;
  snapshots: boolean;
  tracedTabs: string[];
}

/**
 * Export a `TraceSession` to `.zip` (default) or `.json` atomically.
 */
export async function exportTraceBundle(
  session: TraceSession,
  outputPath: string,
  tracedTabShortIds: string[],
): Promise<{ path: string; bytes: number; format: "zip" | "json" }> {
  const ext = path.extname(outputPath).toLowerCase();
  const format: "zip" | "json" = ext === ".json" ? "json" : "zip";

  const metadata: TraceBundleMetadata = {
    version: 1,
    exportedAt: new Date().toISOString(),
    eventCount: session.timeline.length,
    startSeq: session.startSeq,
    screenshots: session.screenshots,
    snapshots: session.snapshots,
    tracedTabs: tracedTabShortIds,
  };

  const tracePayload = JSON.stringify(
    {
      metadata,
      events: session.timeline,
    },
    null,
    2,
  );

  let outputBuffer: Uint8Array;
  if (format === "json") {
    outputBuffer = Buffer.from(tracePayload, "utf8");
  } else {
    const files: Record<string, Uint8Array> = {
      "trace.json": strToU8(tracePayload),
    };
    if (session.tempDir) {
      const assetsDir = path.join(session.tempDir, "assets");
      try {
        const entries = await readdir(assetsDir);
        for (const entry of entries) {
          const fileBytes = await readFile(path.join(assetsDir, entry));
          files[`assets/${entry}`] = new Uint8Array(fileBytes);
        }
      } catch {
        // No assets directory yet — valid when no screenshots/snapshots were captured.
      }
    }
    outputBuffer = zipSync(files, { level: 6 });
  }

  const parent = path.dirname(outputPath);
  await mkdir(parent, { recursive: true });
  const browserHome = process.env.BB_BROWSER_HOME || path.join(os.homedir(), ".bb-browser");
  const canonicalHome = await resolveWithExistingAncestorAsync(browserHome);
  const resolvedParent = await realpath(parent);
  if (
    isPathInside(canonicalHome, resolvedParent) ||
    isPathInside(canonicalHome, path.join(resolvedParent, path.basename(outputPath)))
  ) {
    throw new Error(`Refusing to write inside daemon home: ${outputPath}`);
  }

  const tmpPath = `${outputPath}.tmp-${process.pid}-${Date.now()}-${randomBytes(6).toString("hex")}`;
  try {
    await writeFile(tmpPath, outputBuffer);
    await rename(tmpPath, outputPath);
  } catch (error) {
    try {
      await unlink(tmpPath);
    } catch {
      // best effort cleanup
    }
    throw error;
  }

  return { path: outputPath, bytes: outputBuffer.byteLength, format };
}
