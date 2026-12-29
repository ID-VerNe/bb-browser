/**
 * Trace bundle persistence and path safety helpers.
 *
 * Exports a TraceSession into a portable `.zip` archive (using `fflate`) or
 * `.json` file on disk so traces survive daemon restarts. Binary assets
 * (per-action PNG screenshots and accessibility snapshots) are read from the
 * session's temporary spill directory rather than held in RAM.
 */

import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, open, readdir, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AsyncZipDeflate, Zip, ZipPassThrough, strToU8 } from "fflate";
import type { TraceSession } from "./tab-state.js";
import {
  isPathInside,
  resolveWithExistingAncestorAsync,
  resolveWithinRootAsync,
  type InvokeSource,
} from "./security.js";

/** Maximum cumulative spilled asset size per trace session (100 MiB). */
export const MAX_TRACE_SPILLED_BYTES = 100 * 1024 * 1024;

/** Image formats that are already compressed; store uncompressed (level 0) in ZIP. */
const PRECOMPRESSED_ASSET_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);

const TRACE_READ_CHUNK_BYTES = 64 * 1024;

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

async function streamTraceZipToFile(
  tmpPath: string,
  tracePayload: string,
  assetsDir?: string,
): Promise<number> {
  const writeStream = createWriteStream(tmpPath);
  let bytes = 0;
  let needsDrain = false;
  let streamError: unknown = null;
  let settled = false;

  let resolveFinished!: () => void;
  let rejectFinished!: (err: unknown) => void;
  const finished = new Promise<void>((resolve, reject) => {
    resolveFinished = resolve;
    rejectFinished = reject;
  });
  // Prevent unhandled rejection if error occurs before `await finished`.
  finished.catch(() => {});

  const failStream = (err: unknown): void => {
    if (!streamError) streamError = err;
    if (!settled) {
      settled = true;
      rejectFinished(err);
    }
  };

  writeStream.on("error", failStream);
  writeStream.on("finish", () => {
    if (!settled) {
      settled = true;
      resolveFinished();
    }
  });

  const zip = new Zip((err, data, final) => {
    if (err) {
      failStream(err);
      writeStream.destroy();
      return;
    }
    if (streamError) return;
    if (data.byteLength > 0) {
      bytes += data.byteLength;
      if (!writeStream.write(data)) {
        needsDrain = true;
      }
    }
    if (final) {
      writeStream.end();
    }
  });

  const waitForDrain = async (): Promise<void> => {
    if (streamError) throw streamError;
    if (!needsDrain) return;
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        writeStream.off("drain", onDrain);
        writeStream.off("error", onError);
        writeStream.off("close", onClose);
      };
      const onDrain = () => {
        cleanup();
        needsDrain = false;
        resolve();
      };
      const onError = (err: unknown) => {
        cleanup();
        reject(err);
      };
      const onClose = () => {
        cleanup();
        needsDrain = false;
        resolve();
      };
      writeStream.once("drain", onDrain);
      writeStream.once("error", onError);
      writeStream.once("close", onClose);
    });
    if (streamError) throw streamError;
  };

  try {
    const traceEntry = new AsyncZipDeflate("trace.json", { level: 6 });
    zip.add(traceEntry);
    traceEntry.push(strToU8(tracePayload), true);
    await waitForDrain();

    if (assetsDir) {
      let entries: string[] = [];
      try {
        entries = await readdir(assetsDir);
      } catch {
        // No assets directory yet — valid when no screenshots/snapshots were captured.
      }

      for (const entry of entries) {
        if (streamError) throw streamError;
        const assetPath = path.join(assetsDir, entry);
        let fh;
        try {
          fh = await open(assetPath, "r");
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === "ENOENT") {
            // Spilled asset disappeared (e.g. temp dir cleanup during active export); skip cleanly.
            continue;
          }
          throw err;
        }

        try {
          const entryExt = path.extname(entry).toLowerCase();
          const zipEntry = PRECOMPRESSED_ASSET_EXTS.has(entryExt)
            ? new ZipPassThrough(`assets/${entry}`)
            : new AsyncZipDeflate(`assets/${entry}`, { level: 6 });
          zip.add(zipEntry);

          const readStream = fh.createReadStream({ highWaterMark: TRACE_READ_CHUNK_BYTES });
          for await (const chunk of readStream) {
            if (streamError) throw streamError;
            const u8 = chunk instanceof Uint8Array ? chunk : Buffer.from(chunk);
            zipEntry.push(u8, false);
            await waitForDrain();
          }
          zipEntry.push(new Uint8Array(0), true);
          await waitForDrain();
        } finally {
          await fh.close().catch(() => {});
        }
      }
    }

    zip.end();
    await finished;
    return bytes;
  } catch (error) {
    try {
      zip.terminate();
    } catch {
      // best effort
    }
    writeStream.destroy();
    throw error;
  }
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

  // Validate output path safety before creating directories, opening streams, or reading assets.
  const browserHome = process.env.BB_BROWSER_HOME || path.join(os.homedir(), ".bb-browser");
  const canonicalHome = await resolveWithExistingAncestorAsync(browserHome);
  const canonicalOutput = await resolveWithExistingAncestorAsync(outputPath);
  if (isPathInside(canonicalHome, canonicalOutput)) {
    throw new Error(`Refusing to write inside daemon home: ${outputPath}`);
  }

  const parent = path.dirname(outputPath);
  await mkdir(parent, { recursive: true });
  const resolvedParent = await realpath(parent);
  if (
    isPathInside(canonicalHome, resolvedParent) ||
    isPathInside(canonicalHome, path.join(resolvedParent, path.basename(outputPath)))
  ) {
    throw new Error(`Refusing to write inside daemon home: ${outputPath}`);
  }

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

  const tmpPath = `${outputPath}.tmp-${process.pid}-${Date.now()}-${randomBytes(6).toString("hex")}`;
  try {
    let bytes: number;
    if (format === "json") {
      const outputBuffer = Buffer.from(tracePayload, "utf8");
      await writeFile(tmpPath, outputBuffer);
      bytes = outputBuffer.byteLength;
    } else {
      const assetsDir = session.tempDir ? path.join(session.tempDir, "assets") : undefined;
      bytes = await streamTraceZipToFile(tmpPath, tracePayload, assetsDir);
    }
    await rename(tmpPath, outputPath);
    return { path: outputPath, bytes, format };
  } catch (error) {
    try {
      await unlink(tmpPath);
    } catch {
      // best effort cleanup
    }
    throw error;
  }
}
