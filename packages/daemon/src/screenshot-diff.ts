/**
 * Pure-JS PNG pixel diff engine for the daemon.
 *
 * Uses `pngjs` for pure-JS PNG decode/encode and `pixelmatch` for YIQ
 * perceptual pixel comparison with zero native C++ addons.
 *
 * Handles dimension mismatches by padding the smaller canvas with transparent
 * pixels and counting all out-of-bounds pixels as changed (highlighted in red
 * when a diff PNG is requested).
 */

import { PNG } from "pngjs";
import pixelmatch from "pixelmatch";
import type { Request } from "@bb-browser/shared";
import type { ScreenshotOptionsSignature } from "./tab-state.js";

/** Maximum cached per-tab baseline PNG size (16 MiB) so daemon memory stays bounded. */
export const MAX_CACHED_SCREENSHOT_BYTES = 16 * 1024 * 1024;

/** Maximum baseline PNG payload/file size accepted by `diff screenshot` (16 MiB). */
export const MAX_DIFF_BASELINE_BYTES = 16 * 1024 * 1024;

/** Default pixel-change ratio threshold (0 = any pixel difference counts as changed). */
export const DEFAULT_DIFF_THRESHOLD = 0;

/** Internal YIQ perceptual color tolerance passed to pixelmatch. */
const PIXELMATCH_COLOR_THRESHOLD = 0.1;

/** Standard 8-byte PNG file signature. */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface ScreenshotDiffOptions {
  /** Pixel change ratio threshold in [0, 1]. Default 0 (`changed = pixelChangeRatio > threshold`). */
  threshold?: number;
  /** When true, encode and return a red-highlighted diff PNG buffer. */
  generateDiffImage?: boolean;
}

export interface ScreenshotDiffResult {
  changed: boolean;
  diffPixels: number;
  totalPixels: number;
  pixelChangeRatio: number;
  width: number;
  height: number;
  diffPng?: Buffer;
}

/** Check whether a buffer begins with the 8-byte PNG magic header. */
export function isPngBuffer(buf: Buffer): boolean {
  return buf.length >= PNG_SIGNATURE.length && buf.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE);
}

/** Validate a pixel-change ratio threshold strictly within [0, 1]. */
export function validateDiffThreshold(raw: unknown): number {
  if (raw === undefined || raw === null) return DEFAULT_DIFF_THRESHOLD;
  if (typeof raw === "boolean") {
    throw new Error(`Invalid threshold "${String(raw)}": must be a number between 0 and 1.`);
  }
  const value = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (
    (typeof raw === "string" && raw.trim() === "") ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > 1
  ) {
    throw new Error(`Invalid threshold "${String(raw)}": must be a number between 0 and 1.`);
  }
  return value;
}

/** Build a normalized screenshot option signature and deterministic cache key. */
export function normalizeScreenshotOptions(
  request: Pick<Request, "fullPage" | "ref" | "annotate" | "format" | "quality">,
): { options: ScreenshotOptionsSignature; optionsKey: string } {
  const ref = request.ref ? String(request.ref).replace(/^@/, "").trim() || undefined : undefined;
  const format = (request.format ?? "png") as "png" | "jpeg" | "webp";
  const options: ScreenshotOptionsSignature = {
    fullPage: Boolean(request.fullPage),
    ...(ref !== undefined ? { ref } : {}),
    annotate: Boolean(request.annotate),
    format,
    ...(request.quality !== undefined ? { quality: request.quality } : {}),
  };
  const optionsKey = JSON.stringify([
    options.fullPage,
    options.ref ?? null,
    options.annotate,
    options.format,
    options.quality ?? null,
  ]);
  return { options, optionsKey };
}

function decodePng(buf: Buffer, label: string): PNG {
  if (!isPngBuffer(buf)) {
    throw new Error(`${label} is not a valid PNG image.`);
  }
  try {
    return PNG.sync.read(buf);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to decode ${label} PNG: ${detail}`);
  }
}

/** Extract a top-left `(width x height)` RGBA sub-rectangle from a PNG image. */
function extractSubRect(img: PNG, width: number, height: number): Uint8Array {
  if (img.width === width && img.height === height) {
    return img.data;
  }
  const out = new Uint8Array(width * height * 4);
  const rowBytes = width * 4;
  for (let y = 0; y < height; y++) {
    const srcStart = y * img.width * 4;
    out.set(img.data.subarray(srcStart, srcStart + rowBytes), y * rowBytes);
  }
  return out;
}

/**
 * Compare two PNG buffers at the pixel level using YIQ perceptual comparison.
 *
 * When dimensions differ, the comparison canvas is expanded to
 * `(max(w1, w2), max(h1, h2))` by padding the smaller canvas with transparent
 * pixels; all out-of-bounds pixels outside `(min(w1, w2), min(h1, h2))` are
 * counted as changed and highlighted in red in the generated diff PNG.
 */
export function diffPngBuffers(
  baselineBuf: Buffer,
  currentBuf: Buffer,
  options: ScreenshotDiffOptions = {},
): ScreenshotDiffResult {
  const threshold = validateDiffThreshold(options.threshold);
  const generateDiffImage = Boolean(options.generateDiffImage);

  const baseline = decodePng(baselineBuf, "baseline");
  const current = decodePng(currentBuf, "current screenshot");

  const width = Math.max(baseline.width, current.width);
  const height = Math.max(baseline.height, current.height);
  const totalPixels = width * height;

  if (totalPixels === 0) {
    return {
      changed: false,
      diffPixels: 0,
      totalPixels: 0,
      pixelChangeRatio: 0,
      width,
      height,
      ...(generateDiffImage ? { diffPng: PNG.sync.write(new PNG({ width, height })) } : {}),
    };
  }

  let diffPixels: number;
  let diffPng: Buffer | undefined;

  if (baseline.width === current.width && baseline.height === current.height) {
    const outPng = generateDiffImage ? new PNG({ width, height }) : null;
    diffPixels = pixelmatch(
      baseline.data,
      current.data,
      outPng ? outPng.data : undefined,
      width,
      height,
      {
        threshold: PIXELMATCH_COLOR_THRESHOLD,
        diffColor: [255, 0, 0],
      },
    );
    if (outPng) {
      diffPng = PNG.sync.write(outPng);
    }
  } else {
    const minW = Math.min(baseline.width, current.width);
    const minH = Math.min(baseline.height, current.height);
    const outOfBoundsPixels = totalPixels - minW * minH;

    let overlapDiffPixels = 0;
    let overlapDiffData: Uint8Array | undefined;

    if (minW > 0 && minH > 0) {
      const subA = extractSubRect(baseline, minW, minH);
      const subB = extractSubRect(current, minW, minH);
      if (generateDiffImage) {
        overlapDiffData = new Uint8Array(minW * minH * 4);
      }
      overlapDiffPixels = pixelmatch(
        subA,
        subB,
        overlapDiffData,
        minW,
        minH,
        {
          threshold: PIXELMATCH_COLOR_THRESHOLD,
          diffColor: [255, 0, 0],
        },
      );
    }

    diffPixels = overlapDiffPixels + outOfBoundsPixels;

    if (generateDiffImage) {
      const outPng = new PNG({ width, height });
      const data = outPng.data;
      // Fill the entire canvas with red first, then copy the overlap diff into (0..minW, 0..minH).
      for (let i = 0; i < data.length; i += 4) {
        data[i] = 255;
        data[i + 1] = 0;
        data[i + 2] = 0;
        data[i + 3] = 255;
      }
      if (overlapDiffData && minW > 0 && minH > 0) {
        const rowBytes = minW * 4;
        for (let y = 0; y < minH; y++) {
          const srcStart = y * rowBytes;
          data.set(overlapDiffData.subarray(srcStart, srcStart + rowBytes), y * width * 4);
        }
      }
      diffPng = PNG.sync.write(outPng);
    }
  }

  const pixelChangeRatio = diffPixels / totalPixels;
  const changed = pixelChangeRatio > threshold;

  return {
    changed,
    diffPixels,
    totalPixels,
    pixelChangeRatio,
    width,
    height,
    ...(diffPng ? { diffPng } : {}),
  };
}
