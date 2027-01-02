import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PNG } from "pngjs";
import type { Request } from "@bb-browser/shared";
import {
  diffPngBuffers,
  isPngBuffer,
  MAX_DIFF_BASELINE_BYTES,
  validateDiffThreshold,
} from "../screenshot-diff.js";
import { MAX_TAB_SCREENSHOT_CACHE_BYTES, TabState, TabStateManager } from "../tab-state.js";
import { dispatchRequest } from "../command-dispatch.js";
import type { CdpConnection, CdpTargetInfo } from "../cdp-connection.js";

/** Create a solid RGBA PNG buffer, optionally overriding a rectangular region. */
function makePng(
  width: number,
  height: number,
  bg: [number, number, number, number] = [255, 255, 255, 255],
  patch?: { x: number; y: number; w: number; h: number; color: [number, number, number, number] },
): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const inPatch =
        patch &&
        x >= patch.x &&
        x < patch.x + patch.w &&
        y >= patch.y &&
        y < patch.y + patch.h;
      const [r, g, b, a] = inPatch ? patch!.color : bg;
      png.data[idx] = r;
      png.data[idx + 1] = g;
      png.data[idx + 2] = b;
      png.data[idx + 3] = a;
    }
  }
  return PNG.sync.write(png);
}

interface FakeCdpHarness {
  cdp: CdpConnection;
  tabManager: TabStateManager;
  closedTargets: string[];
  navigatedUrls: string[];
  setCurrentPng: (buf: Buffer) => void;
  setUrlPngMap: (map: Record<string, Buffer>) => void;
  setCaptureError: (err: Error | null) => void;
}

function createFakeCdp(initialPng: Buffer, initialUrl = "https://example.com/"): FakeCdpHarness {
  const tabManager = new TabStateManager();
  const mainTargetId = "TARGET_MAIN_0001";
  tabManager.addTab(mainTargetId);
  const mainTarget: CdpTargetInfo = {
    id: mainTargetId,
    type: "page",
    title: "Example",
    url: initialUrl,
  };

  let currentPng = initialPng;
  let urlPngMap: Record<string, Buffer> = {};
  let captureError: Error | null = null;
  let tempCounter = 0;
  const closedTargets: string[] = [];
  const navigatedUrls: string[] = [];
  const targetUrls = new Map<string, string>([[mainTargetId, initialUrl]]);

  const cdp = {
    tabManager,
    currentTargetId: mainTargetId,
    async ensurePageTarget(): Promise<CdpTargetInfo> {
      return mainTarget;
    },
    async getTargets(): Promise<CdpTargetInfo[]> {
      return [mainTarget];
    },
    async attachAndEnable(targetId: string): Promise<void> {
      tabManager.addTab(targetId);
    },
    async browserCommand<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
      if (method === "Target.createTarget") {
        tempCounter += 1;
        const targetId = `TARGET_TEMP_${tempCounter}`;
        targetUrls.set(targetId, String(params?.url ?? "about:blank"));
        return { targetId } as T;
      }
      if (method === "Target.closeTarget") {
        closedTargets.push(String(params?.targetId ?? ""));
        return { success: true } as T;
      }
      return {} as T;
    },
    async pageCommand<T = unknown>(targetId: string, method: string, params?: Record<string, unknown>): Promise<T> {
      if (method === "Page.navigate") {
        const url = String(params?.url ?? "");
        navigatedUrls.push(url);
        targetUrls.set(targetId, url);
        const tab = tabManager.getTab(targetId);
        if (tab) {
          tab.lastUrl = url;
          tab.invalidateChallengeCache();
        }
        return { frameId: "main" } as T;
      }
      return {} as T;
    },
    async sessionCommand<T = unknown>(targetId: string, method: string): Promise<T> {
      if (method === "Page.captureScreenshot") {
        if (captureError) throw captureError;
        const url = targetUrls.get(targetId);
        const buf = (url && urlPngMap[url]) ? urlPngMap[url] : currentPng;
        return { data: buf.toString("base64") } as T;
      }
      if (method === "Page.getLayoutMetrics") {
        return {
          cssContentSize: { width: 100, height: 100 },
          cssLayoutViewport: { clientWidth: 100, clientHeight: 100 },
        } as T;
      }
      return {} as T;
    },
    async evaluate<T = unknown>(targetId: string, expression: string): Promise<T> {
      if (expression === "document.readyState") {
        return "complete" as T;
      }
      if (expression === "window.location.href") {
        return (targetUrls.get(targetId) ?? initialUrl) as T;
      }
      if (expression.includes("document.querySelector")) {
        if (expression.includes("#missing")) {
          return { error: 'Selector matched no elements: #missing' } as T;
        }
        return { left: 10, top: 10, width: 20, height: 20 } as T;
      }
      if (expression.includes("window.scrollX")) {
        return { x: 0, y: 0 } as T;
      }
      return "visible" as T;
    },
  } as unknown as CdpConnection;

  return {
    cdp,
    tabManager,
    closedTargets,
    navigatedUrls,
    setCurrentPng: (buf) => { currentPng = buf; },
    setUrlPngMap: (map) => { urlPngMap = map; },
    setCaptureError: (err) => { captureError = err; },
  };
}

describe("screenshot-diff pure-JS PNG pixel diff engine", () => {
  it("reports zero diff for identical PNG buffers", () => {
    const png = makePng(8, 8, [30, 120, 200, 255]);
    const res = diffPngBuffers(png, png, { threshold: 0, generateDiffImage: true });
    assert.equal(res.changed, false);
    assert.equal(res.diffPixels, 0);
    assert.equal(res.totalPixels, 64);
    assert.equal(res.pixelChangeRatio, 0);
    assert.equal(res.width, 8);
    assert.equal(res.height, 8);
    assert.ok(res.diffPng && isPngBuffer(res.diffPng));
  });

  it("detects changed pixels, highlights them red, and respects threshold boundary", () => {
    const base = makePng(4, 4, [255, 255, 255, 255]);
    // Change 4 out of 16 pixels = 0.25 ratio
    const next = makePng(4, 4, [255, 255, 255, 255], {
      x: 0,
      y: 0,
      w: 2,
      h: 2,
      color: [0, 0, 0, 255],
    });

    const atZero = diffPngBuffers(base, next, { threshold: 0, generateDiffImage: true });
    assert.equal(atZero.changed, true);
    assert.equal(atZero.diffPixels, 4);
    assert.equal(atZero.totalPixels, 16);
    assert.equal(atZero.pixelChangeRatio, 0.25);

    // Verify changed pixel (0,0) is highlighted red [255, 0, 0, 255] in diff PNG
    const decoded = PNG.sync.read(atZero.diffPng!);
    assert.equal(decoded.data[0], 255);
    assert.equal(decoded.data[1], 0);
    assert.equal(decoded.data[2], 0);
    assert.equal(decoded.data[3], 255);

    // Exact boundary: pixelChangeRatio === threshold -> changed: false
    const atBoundary = diffPngBuffers(base, next, { threshold: 0.25 });
    assert.equal(atBoundary.changed, false);
    assert.equal(atBoundary.pixelChangeRatio, 0.25);

    // Slightly below ratio -> changed: true
    const belowBoundary = diffPngBuffers(base, next, { threshold: 0.24 });
    assert.equal(belowBoundary.changed, true);
  });

  it("pads dimension mismatches with transparent pixels and counts out-of-bounds area as changed", () => {
    const small = makePng(4, 4, [0, 0, 0, 0]);
    // Larger image is also transparent, so ONLY dimension mismatch creates out-of-bounds diff
    const wider = makePng(6, 4, [0, 0, 0, 0]);
    const res = diffPngBuffers(small, wider, { threshold: 0, generateDiffImage: true });

    assert.equal(res.width, 6);
    assert.equal(res.height, 4);
    assert.equal(res.totalPixels, 24);
    assert.equal(res.diffPixels, 8);
    assert.equal(res.pixelChangeRatio, 8 / 24);
    assert.equal(res.changed, true);

    // Out-of-bounds pixel (4, 0) must be highlighted red [255, 0, 0, 255]
    const decoded = PNG.sync.read(res.diffPng!);
    const oobIdx = (0 * 6 + 4) * 4;
    assert.equal(decoded.data[oobIdx], 255);
    assert.equal(decoded.data[oobIdx + 1], 0);
    assert.equal(decoded.data[oobIdx + 2], 0);
    assert.equal(decoded.data[oobIdx + 3], 255);

    // Cross-dimension mismatch (4x6 vs 6x4) -> canvas 6x6 = 36, overlap 4x4 = 16, oob = 20
    const tall = makePng(4, 6, [100, 100, 100, 255]);
    const wide = makePng(6, 4, [100, 100, 100, 255]);
    const cross = diffPngBuffers(tall, wide, { threshold: 0 });
    assert.equal(cross.width, 6);
    assert.equal(cross.height, 6);
    assert.equal(cross.totalPixels, 36);
    assert.equal(cross.diffPixels, 20);
  });

  it("rejects non-PNG buffers and out-of-range thresholds", () => {
    const valid = makePng(2, 2);
    const notPng = Buffer.from("not a png file");
    assert.throws(() => diffPngBuffers(notPng, valid), /not a valid PNG/);
    assert.throws(() => diffPngBuffers(valid, notPng), /not a valid PNG/);

    assert.equal(validateDiffThreshold(undefined), 0);
    assert.equal(validateDiffThreshold(0), 0);
    assert.equal(validateDiffThreshold(1), 1);
    assert.equal(validateDiffThreshold(0.05), 0.05);
    for (const bad of [-0.01, 1.01, Number.NaN, Number.POSITIVE_INFINITY, "", "abc", true]) {
      assert.throws(() => validateDiffThreshold(bad), /Invalid threshold/);
    }
  });
});

describe("TabState screenshot baseline cache", () => {
  it("stores bounded PNGs, advances s1/s2 revisions, caps at 16 MiB, and invalidates on navigation", () => {
    let seq = 0;
    const tab = new TabState("TARGET_1", "t001", () => ++seq);
    assert.equal(tab.lastScreenshot, null);
    assert.equal(tab.nextScreenshotRevision(), "s1");
    assert.equal(tab.nextScreenshotRevision(), "s2");

    const smallPng = makePng(4, 4);
    const stored = tab.setScreenshotCache({
      png: smallPng,
      revision: "s2",
      url: "https://example.com/",
      options: { fullPage: false, annotate: false, format: "png" },
      optionsKey: "k1",
    });
    assert.equal(stored, true);
    const cached = tab.lastScreenshot as TabState["lastScreenshot"];
    assert.ok(cached);
    assert.equal(cached.revision, "s2");

    // Invalidation via navigation hook clears screenshot cache
    tab.invalidateChallengeCache();
    assert.equal(tab.lastScreenshot, null);

    // Oversized buffer (> 16 MiB) is rejected and clears cache
    const oversized = Buffer.alloc(MAX_TAB_SCREENSHOT_CACHE_BYTES + 1);
    const storedOversized = tab.setScreenshotCache({
      png: oversized,
      revision: "s3",
      url: "https://example.com/",
      options: { fullPage: false, annotate: false, format: "png" },
      optionsKey: "k1",
    });
    assert.equal(storedOversized, false);
    assert.equal(tab.lastScreenshot, null);
  });
});

describe("daemon dispatch: screenshot --if-changed", () => {
  let prevPinixHome: string | undefined;
  let tempPinixHome: string;

  before(() => {
    prevPinixHome = process.env.PINIX_HOME;
    tempPinixHome = mkdtempSync(path.join(tmpdir(), "bb-screenshot-if-changed-"));
    process.env.PINIX_HOME = tempPinixHome;
  });

  after(() => {
    if (prevPinixHome === undefined) delete process.env.PINIX_HOME;
    else process.env.PINIX_HOME = prevPinixHome;
    rmSync(tempPinixHome, { recursive: true, force: true });
  });

  it("returns changed: true s1 on first capture, changed: false s1 on unchanged, and s2 on mutation above threshold", async () => {
    const img1 = makePng(4, 4, [255, 255, 255, 255]);
    const img2SmallChange = makePng(4, 4, [255, 255, 255, 255], {
      x: 0, y: 0, w: 1, h: 1, color: [0, 0, 0, 255], // 1/16 = 0.0625
    });
    const img3BigChange = makePng(4, 4, [255, 255, 255, 255], {
      x: 0, y: 0, w: 2, h: 2, color: [0, 0, 0, 255], // 4/16 = 0.25
    });

    const harness = createFakeCdp(img1);

    // 1. First capture -> changed: true, revision: s1, includes dataUrl & path
    const r1 = await dispatchRequest(harness.cdp, {
      method: "screenshot",
      ifChanged: true,
      threshold: 0.1,
      includeBase64: true,
    });
    assert.equal(r1.error, undefined);
    assert.equal(r1.result?.changed, true);
    assert.equal(r1.result?.revision, "s1");
    assert.ok(r1.result?.dataUrl?.startsWith("data:image/png;base64,"));
    assert.ok(r1.result?.path);

    // 2. Second capture (identical) -> changed: false, revision: s1, pixelChangeRatio: 0, NO dataUrl, NO path
    const r2 = await dispatchRequest(harness.cdp, {
      method: "screenshot",
      ifChanged: true,
      threshold: 0.1,
      includeBase64: true,
    });
    assert.equal(r2.error, undefined);
    assert.equal(r2.result?.changed, false);
    assert.equal(r2.result?.revision, "s1");
    assert.equal(r2.result?.pixelChangeRatio, 0);
    assert.equal(r2.result?.dataUrl, undefined);
    assert.equal(r2.result?.path, undefined);

    // 3. Small mutation below threshold (0.0625 <= 0.1) -> still changed: false, revision: s1
    harness.setCurrentPng(img2SmallChange);
    const r3 = await dispatchRequest(harness.cdp, {
      method: "screenshot",
      ifChanged: true,
      threshold: 0.1,
      includeBase64: true,
    });
    assert.equal(r3.error, undefined);
    assert.equal(r3.result?.changed, false);
    assert.equal(r3.result?.revision, "s1");
    assert.equal(r3.result?.pixelChangeRatio, 1 / 16);
    assert.equal(r3.result?.dataUrl, undefined);

    // 4. Big mutation above threshold (0.25 > 0.1) -> changed: true, revision: s2, saves file & dataUrl
    harness.setCurrentPng(img3BigChange);
    const r4 = await dispatchRequest(harness.cdp, {
      method: "screenshot",
      ifChanged: true,
      threshold: 0.1,
      includeBase64: true,
    });
    assert.equal(r4.error, undefined);
    assert.equal(r4.result?.changed, true);
    assert.equal(r4.result?.revision, "s2");
    assert.equal(r4.result?.pixelChangeRatio, 0.25);
    assert.ok(r4.result?.dataUrl?.startsWith("data:image/png;base64,"));
    assert.ok(r4.result?.path);

    // 5. Changing --full option invalidates baseline -> changed: true, revision: s3
    const r5 = await dispatchRequest(harness.cdp, {
      method: "screenshot",
      ifChanged: true,
      fullPage: true,
      includeBase64: true,
    });
    assert.equal(r5.error, undefined);
    assert.equal(r5.result?.changed, true);
    assert.equal(r5.result?.revision, "s3");

    // 6. Rejects --if-changed with non-PNG format
    const r6 = await dispatchRequest(harness.cdp, {
      method: "screenshot",
      ifChanged: true,
      format: "jpeg",
    });
    assert.ok(r6.error?.message.includes("PNG"));
  });
});

describe("daemon dispatch: diff screenshot & diff url", () => {
  let prevPinixHome: string | undefined;
  let tempPinixHome: string;

  before(() => {
    prevPinixHome = process.env.PINIX_HOME;
    tempPinixHome = mkdtempSync(path.join(tmpdir(), "bb-diff-pinix-home-"));
    process.env.PINIX_HOME = tempPinixHome;
  });

  after(() => {
    if (prevPinixHome === undefined) delete process.env.PINIX_HOME;
    else process.env.PINIX_HOME = prevPinixHome;
    rmSync(tempPinixHome, { recursive: true, force: true });
  });

  it("diffs current capture against local baseline PNG and supports --selector", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "bb-diff-daemon-"));
    try {
      const basePng = makePng(4, 4, [255, 255, 255, 255]);
      const currPng = makePng(4, 4, [255, 255, 255, 255], {
        x: 0, y: 0, w: 2, h: 2, color: [10, 10, 10, 255],
      });
      const basePath = path.join(tmp, "baseline.png");
      writeFileSync(basePath, basePng);

      const harness = createFakeCdp(currPng);
      const res = await dispatchRequest(harness.cdp, {
        method: "diff",
        action: "screenshot",
        baseline: basePath,
        selector: "#box",
        threshold: 0.05,
        includeBase64: true,
      });

      assert.equal(res.error, undefined);
      assert.equal(res.result?.changed, true);
      assert.equal(res.result?.diffPixels, 4);
      assert.equal(res.result?.totalPixels, 16);
      assert.equal(res.result?.pixelChangeRatio, 0.25);
      assert.ok(res.result?.dataUrl?.startsWith("data:image/png;base64,"));
      assert.ok(res.result?.path?.startsWith("pinix://browser/screenshots/diff-"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces Hub baseline security: rejects raw filesystem path, allows bounded baselineBase64", async () => {
    const basePng = makePng(4, 4, [255, 255, 255, 255]);
    const harness = createFakeCdp(basePng);
    const resolvePublic = async () => ["93.184.216.34"];

    // Remote Hub passing raw filesystem path MUST be rejected
    const rejected = await dispatchRequest(
      harness.cdp,
      {
        method: "diff",
        action: "screenshot",
        baseline: "/etc/passwd",
      } as Request,
      { source: "hub", resolveAddresses: resolvePublic },
    );
    assert.ok(rejected.error?.message.includes("not allowed for remote Hub callers"));

    // Remote Hub passing bounded baselineBase64 succeeds
    const allowed = await dispatchRequest(
      harness.cdp,
      {
        method: "diff",
        action: "screenshot",
        baselineBase64: basePng.toString("base64"),
        includeBase64: true,
      },
      { source: "hub", resolveAddresses: resolvePublic },
    );
    assert.equal(allowed.error, undefined);
    assert.equal(allowed.result?.changed, false);
    assert.equal(allowed.result?.diffPixels, 0);

    // Oversized baselineBase64 (> 16 MiB) is rejected
    const oversizedBase64 = "A".repeat(Math.ceil((MAX_DIFF_BASELINE_BYTES * 4) / 3) + 64);
    const tooBig = await dispatchRequest(
      harness.cdp,
      {
        method: "diff",
        action: "screenshot",
        baselineBase64: oversizedBase64,
      },
      { source: "hub", resolveAddresses: resolvePublic },
    );
    assert.ok(tooBig.error?.message.includes("exceeds maximum size"));
  });

  it("diffs two URLs, cleans up temporary tab in finally (including on error), and enforces guardRemotePageUrl", async () => {
    const png1 = makePng(4, 4, [255, 255, 255, 255]);
    const png2 = makePng(4, 4, [255, 255, 255, 255], {
      x: 0, y: 0, w: 2, h: 2, color: [200, 0, 0, 255],
    });
    const harness = createFakeCdp(png1);
    harness.setUrlPngMap({
      "https://a.example/": png1,
      "https://b.example/": png2,
    });

    const res = await dispatchRequest(harness.cdp, {
      method: "diff",
      action: "url",
      url1: "https://a.example/",
      url2: "https://b.example/",
      screenshot: true,
      includeBase64: true,
    });
    assert.equal(res.error, undefined);
    assert.equal(res.result?.changed, true);
    assert.equal(res.result?.diffPixels, 4);
    assert.equal(res.result?.totalPixels, 16);
    assert.equal(res.result?.pixelChangeRatio, 0.25);
    assert.equal(harness.closedTargets.length, 1);

    // Temporary tab must still be closed in finally when capture fails
    harness.setCaptureError(new Error("simulated CDP capture failure"));
    const failed = await dispatchRequest(harness.cdp, {
      method: "diff",
      action: "url",
      url1: "https://a.example/",
      url2: "https://b.example/",
      screenshot: true,
    });
    assert.ok(failed.error?.message.includes("simulated CDP capture failure"));
    assert.equal(harness.closedTargets.length, 2);
    harness.setCaptureError(null);

    // Remote Hub security: guardRemotePageUrl / guardNavigationUrl blocks file:// and private IPs on BOTH URLs
    const hubFileBlocked = await dispatchRequest(
      harness.cdp,
      {
        method: "diff",
        action: "url",
        url1: "https://a.example/",
        url2: "file:///etc/passwd",
        screenshot: true,
      },
      { source: "hub", resolveAddresses: async () => ["93.184.216.34"] },
    );
    assert.ok(hubFileBlocked.error, "Hub must reject file:// in diff url");
    // Must fail before creating any temporary tab
    assert.equal(harness.closedTargets.length, 2);

    const hubPrivateBlocked = await dispatchRequest(
      harness.cdp,
      {
        method: "diff",
        action: "url",
        url1: "http://127.0.0.1:8080/",
        url2: "https://b.example/",
        screenshot: true,
      },
      { source: "hub", resolveAddresses: async () => ["127.0.0.1"] },
    );
    assert.ok(hubPrivateBlocked.error, "Hub must reject private/loopback URLs in diff url");
    assert.equal(harness.closedTargets.length, 2);
  });
});
