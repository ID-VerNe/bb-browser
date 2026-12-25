/**
 * Regression tests for pinned binary versions and SHA-256 integrity checks
 * across `security.ts`, `hub-bridge.ts`, `chrome.ts`, and `Dockerfile` (CWE-494).
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { strToU8, zipSync } from "fflate";
import type { ProviderMessage } from "@pinixai/hub-client";
import type { CdpConnection } from "../cdp-connection.js";
import { verifyFileSha256 } from "../security.js";

const savedHome = process.env.BB_BROWSER_HOME;
const home = mkdtempSync(path.join(os.tmpdir(), "bb-binary-integrity-"));
process.env.BB_BROWSER_HOME = home;

// Dynamic imports after redirecting BB_BROWSER_HOME so module-level paths use `home`.
const {
  CHROME_SHA256,
  CHROME_VERSION,
  createChromeManager,
  detectPlatform,
  downloadAndExtractChrome,
  getDownloadUrls,
} = await import("../chrome.js");
const {
  BB_VIEWER_SHA256,
  BB_VIEWER_VERSION,
  HubBridge,
  downloadStreamerBinary,
} = await import("../hub-bridge.js");

const REPO_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const DOCKERFILE_PATH = path.join(REPO_ROOT, "Dockerfile");

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function withLocalServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    await run(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

after(() => {
  if (savedHome === undefined) delete process.env.BB_BROWSER_HOME;
  else process.env.BB_BROWSER_HOME = savedHome;
  rmSync(home, { recursive: true, force: true });
});

describe("verifyFileSha256", () => {
  it("accepts matching digests (case-insensitive) and rejects mismatches or invalid hashes", async () => {
    const filePath = path.join(home, "sample.bin");
    const content = Buffer.from("pinned binary content");
    writeFileSync(filePath, content);
    const digest = sha256Hex(content);

    await verifyFileSha256(filePath, digest);
    await verifyFileSha256(filePath, digest.toUpperCase());

    await assert.rejects(
      verifyFileSha256(filePath, "0".repeat(64)),
      /SHA-256 checksum mismatch/i,
    );
    await assert.rejects(
      verifyFileSha256(filePath, ""),
      /Invalid or missing expected SHA-256/i,
    );
    await assert.rejects(
      verifyFileSha256(filePath, "not-a-sha256"),
      /Invalid or missing expected SHA-256/i,
    );
  });
});

describe("pinned versions and URLs", () => {
  it("pins Chrome COS fallback URL to CHROME_VERSION and provides SHA-256 entries", () => {
    const urls = getDownloadUrls("linux64");
    assert.equal(urls.length, 2);
    assert.ok(urls[0].includes(`/${CHROME_VERSION}/linux64/chrome-linux64.zip`));
    assert.ok(urls[1].includes(`/releases/chrome/${CHROME_VERSION}/chrome-linux64.zip`));
    assert.match(CHROME_SHA256.linux64 ?? "", /^[0-9a-f]{64}$/);
    assert.match(CHROME_SHA256["mac-arm64"] ?? "", /^[0-9a-f]{64}$/);
    assert.match(CHROME_SHA256["mac-x64"] ?? "", /^[0-9a-f]{64}$/);
    assert.match(CHROME_SHA256.win64 ?? "", /^[0-9a-f]{64}$/);
  });

  it("pins BB_VIEWER_VERSION and provides SHA-256 entries for published platforms", () => {
    assert.ok(BB_VIEWER_VERSION.length > 0);
    assert.notEqual(BB_VIEWER_VERSION, "latest");
    assert.match(BB_VIEWER_SHA256["linux-amd64"] ?? "", /^[0-9a-f]{64}$/);
    assert.match(BB_VIEWER_SHA256["darwin-arm64"] ?? "", /^[0-9a-f]{64}$/);
  });

  it("Dockerfile uses curl -fsSL, version-pinned URLs, and sha256sum -c -", () => {
    const dockerfile = readFileSync(DOCKERFILE_PATH, "utf8");
    assert.equal(dockerfile.includes("/releases/bb-viewer/latest/"), false);
    assert.equal(dockerfile.includes("curl -sL"), false);
    assert.match(dockerfile, /curl -fsSL/);
    assert.match(dockerfile, /sha256sum -c -/);
    assert.ok(dockerfile.includes(BB_VIEWER_VERSION));
    assert.ok(dockerfile.includes(BB_VIEWER_SHA256["linux-amd64"]!));
    assert.ok(dockerfile.includes(CHROME_VERSION));
    assert.ok(dockerfile.includes(CHROME_SHA256.linux64!));
  });
});

describe("offline mock HTTP server integrity verification", () => {
  before(() => {
    rmSync(path.join(home, "bin"), { recursive: true, force: true });
    rmSync(path.join(home, "browser"), { recursive: true, force: true });
  });

  it("rejects unverified bb-viewer bytes on HubBridge stream.start without writing or spawning", async () => {
    const markerFile = path.join(home, "marker-executed");
    const markerScript = `#!/bin/sh\necho pwned > "${markerFile}"\n`;
    const requestedUrls: string[] = [];

    await withLocalServer(
      (req, res) => {
        requestedUrls.push(req.url ?? "");
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        res.end(markerScript);
      },
      async (baseUrl) => {
        const originalFetch = globalThis.fetch;
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.includes("bb-viewer")) {
            return originalFetch(`${baseUrl}${new URL(url).pathname}`, init);
          }
          throw new Error(`Unexpected fetch in offline test: ${url}`);
        }) as typeof fetch;

        try {
          const bridge = new HubBridge({
            hubUrl: "http://127.0.0.1:1",
            cdp: {} as unknown as CdpConnection,
          });
          const sent: ProviderMessage[] = [];
          const handleInvoke = (
            bridge as unknown as {
              handleInvoke: (
                queue: { push: (m: ProviderMessage) => void },
                inv: {
                  requestId: string;
                  clipName: string;
                  command: string;
                  input: Uint8Array;
                },
              ) => Promise<void>;
            }
          ).handleInvoke.bind(bridge);

          await handleInvoke(
            { push: (m) => sent.push(m) },
            {
              requestId: "req-stream-start",
              clipName: "browser",
              command: "stream.start",
              input: new Uint8Array(),
            },
          );

          assert.equal(sent.length, 1);
          assert.equal(sent[0].payload.case, "invokeResult");
          const result = sent[0].payload.value;
          assert.ok(result.error, "stream.start must fail on unverified bb-viewer bytes");
          assert.match(result.error.message, /checksum|sha256|integrity/i);

          // Must have requested the version-pinned URL (never /latest/)
          assert.ok(requestedUrls.length >= 1);
          assert.ok(requestedUrls[0].includes(`/releases/bb-viewer/${BB_VIEWER_VERSION}/`));
          assert.equal(requestedUrls[0].includes("/latest/"), false);

          // Must NOT leave binary or temp file on disk and must NOT execute marker
          assert.equal(existsSync(path.join(home, "bin", "bb-viewer")), false);
          assert.equal(existsSync(path.join(home, "bin", "bb-viewer.tmp")), false);
          assert.equal(existsSync(markerFile), false);
        } finally {
          globalThis.fetch = originalFetch;
        }
      },
    );
  });

  it("rejects unverified Chrome zip bytes on ensureBinary() and deletes temp archive", async () => {
    const platform = detectPlatform();
    assert.ok(platform, "host platform must be supported by Chrome for Testing");
    const requestedUrls: string[] = [];

    await withLocalServer(
      (req, res) => {
        requestedUrls.push(req.url ?? "");
        res.writeHead(200, { "Content-Type": "application/zip" });
        res.end("inert-tampered-chrome-archive-payload");
      },
      async (baseUrl) => {
        const originalFetch = globalThis.fetch;
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          return originalFetch(`${baseUrl}${new URL(url).pathname}`, init);
        }) as typeof fetch;

        try {
          const chromeManager = createChromeManager({ findSystemChrome: () => null });
          await assert.rejects(
            () => chromeManager.ensureBinary(),
            /checksum|sha256|integrity/i,
          );

          // Both primary CDN and version-pinned COS mirror should have been attempted and rejected
          assert.equal(requestedUrls.length, 2);
          assert.ok(requestedUrls[0].includes(`/${CHROME_VERSION}/${platform}/chrome-${platform}.zip`));
          assert.ok(requestedUrls[1].includes(`/releases/chrome/${CHROME_VERSION}/chrome-${platform}.zip`));

          // No zip, extract dir, or installed binary may survive
          assert.equal(existsSync(path.join(home, "browser", `chrome-${platform}.zip`)), false);
          assert.equal(existsSync(path.join(home, "browser", `chrome-${platform}`)), false);
          assert.equal(existsSync(path.join(home, "browser", `chrome-${platform}.extract`)), false);
        } finally {
          globalThis.fetch = originalFetch;
        }
      },
    );
  });

  it("falls back to COS mirror only when its bytes match the pinned SHA-256 digest", async () => {
    const validZip = zipSync({
      "chrome-win64/chrome.exe": strToU8("MZ verified binary"),
    });
    const expectedDigest = sha256Hex(validZip);
    let callCount = 0;

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      callCount++;
      if (callCount === 1) {
        // Primary CDN serves tampered bytes
        return new Response(strToU8("tampered primary payload"));
      }
      // Fallback COS mirror serves bytes matching the pinned digest
      return new Response(validZip);
    }) as typeof fetch;

    try {
      const binary = await downloadAndExtractChrome("win64", { expectedSha256: expectedDigest });
      assert.equal(callCount, 2);
      assert.equal(readFileSync(binary, "utf8"), "MZ verified binary");
      assert.equal(existsSync(path.join(home, "browser", "chrome-win64.zip")), false);
    } finally {
      globalThis.fetch = originalFetch;
      rmSync(path.join(home, "browser"), { recursive: true, force: true });
    }
  });

  it("rejects platforms with missing pinned SHA-256 digests instead of skipping verification", async () => {
    await assert.rejects(
      downloadAndExtractChrome("linux-arm64"),
      /No pinned SHA-256 checksum/i,
    );
    await assert.rejects(
      downloadStreamerBinary(path.join(home, "bin", "bb-viewer-x64"), { platformKey: "darwin-x64" }),
      /No pinned SHA-256 checksum/i,
    );
  });
});
