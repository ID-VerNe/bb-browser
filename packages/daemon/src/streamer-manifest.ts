/**
 * Pinned release metadata and per-platform SHA-256 checksums for `bb-viewer`.
 *
 * Release maintainers MUST update `BB_VIEWER_VERSION` and the corresponding
 * SHA-256 digests whenever publishing a new `bb-viewer` binary.
 */

export type ViewerPlatformKey = "darwin-arm64" | "darwin-x64" | "linux-amd64";

export interface StreamerReleaseManifest {
  readonly version: string;
  readonly baseUrl: string;
  readonly sha256: Readonly<Record<ViewerPlatformKey, string | null>>;
}

export const BB_VIEWER_VERSION = "2026.0526";
export const BB_VIEWER_COS_BASE =
  `https://pinix-blobs-1251447449.cos.ap-beijing.myqcloud.com/releases/bb-viewer/${BB_VIEWER_VERSION}`;

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;

/**
 * Bundled per-platform SHA-256 checksum manifest.
 *
 * Platforms whose digest is `null` (currently `darwin-x64`, which has no
 * published binary yet) fail closed and refuse to download until a verified
 * digest is pinned here.
 */
export const BB_VIEWER_MANIFEST: StreamerReleaseManifest = {
  version: BB_VIEWER_VERSION,
  baseUrl: BB_VIEWER_COS_BASE,
  sha256: {
    "darwin-arm64": "5a12c45df83f4218298cc1d5b2ccf62146fd63977b2764e39dc2ff9c5f8423de",
    "darwin-x64": null,
    "linux-amd64": "c2934ea3cd4280008fc0381e9dfd528864128227728024d503777f8f21ef6f51",
  },
};

/**
 * Return the pinned lowercase SHA-256 hex digest for `key`, or throw if the
 * checksum is missing or malformed. Never falls back to an unverified download.
 */
export function getExpectedStreamerSha256(
  key: ViewerPlatformKey,
  manifest: StreamerReleaseManifest = BB_VIEWER_MANIFEST,
): string {
  const expected = manifest.sha256[key];
  if (typeof expected !== "string" || !SHA256_HEX_PATTERN.test(expected)) {
    throw new Error(
      `No pinned SHA-256 checksum for bb-viewer-${key} (version ${manifest.version}). ` +
        "Refusing unverified download; install bb-viewer manually or update the bundled checksum manifest.",
    );
  }
  return expected.toLowerCase();
}
