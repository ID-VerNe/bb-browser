/**
 * #160 — `download` / `upload` parameter validation.
 *
 * Malformed parameters (non-string `path`, `files: [null]`, non-string file
 * entries) must produce a structured `fail()` response with a clear message,
 * never a native `path.resolve` TypeError leaking through as the HTTP 400.
 */

import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Request } from "@bb-browser/shared";
import { TabStateManager, type TabState } from "../tab-state.js";
import { dispatchRequest } from "../command-dispatch.js";
import type { CdpConnection } from "../cdp-connection.js";

type RecordedCall = { method: string; params: any };

function createMockCdp(tabManager: TabStateManager, recorded: RecordedCall[]): CdpConnection {
  return {
    tabManager,
    ensurePageTarget: async () => ({
      id: "target-1234",
      type: "page",
      title: "Test",
      url: "http://example.com",
    }),
    sessionCommand: async <T = unknown>(
      _targetId: string,
      method: string,
      params: any = {},
    ): Promise<T> => {
      recorded.push({ method, params });
      return {} as T;
    },
    browserCommand: async <T = unknown>(): Promise<T> => ({} as T),
  } as unknown as CdpConnection;
}

let tabManager: TabStateManager;
let tab: TabState;
let recorded: RecordedCall[];
let cdp: CdpConnection;

beforeEach(() => {
  tabManager = new TabStateManager();
  tab = tabManager.addTab("target-1234");
  recorded = [];
  cdp = createMockCdp(tabManager, recorded);
});

function makeRequest(over: Record<string, unknown>): Request {
  return { method: "download", tabId: tab.shortId, ...over } as Request;
}

describe("download invalid parameters (#160)", () => {
  const cases: Array<[label: string, over: Record<string, unknown>, pattern: RegExp]> = [
    ["numeric path", { path: 123 }, /Invalid path: expected a non-empty string, got 123/],
    ["null path", { path: null }, /Invalid path: expected a non-empty string, got null/],
    ["object path", { path: {} }, /Invalid path: expected a non-empty string, got \{\}/],
    ["empty string path", { path: "" }, /Invalid path: expected a non-empty string/],
    ["whitespace path", { path: "   " }, /Invalid path: expected a non-empty string/],
  ];

  for (const [label, over, pattern] of cases) {
    it(`rejects ${label} with a structured error and no CDP calls`, async () => {
      const res = await dispatchRequest(cdp, makeRequest(over));
      assert.ok(res.error, `expected an error for ${label}`);
      assert.match(res.error.message, pattern);
      assert.equal(res.result, undefined);
      assert.equal(recorded.length, 0, "invalid input must not issue CDP calls");
    });
  }
});

describe("upload invalid parameters (#160)", () => {
  const cases: Array<[label: string, over: Record<string, unknown>, pattern: RegExp]> = [
    ["files array with null", { files: [null] }, /Invalid files: expected an array of file path strings, got non-string entry null/],
    ["files array with number", { files: [123] }, /Invalid files: expected an array of file path strings, got non-string entry 123/],
    ["files array with mixed entries", { files: ["/tmp/a", null] }, /Invalid files: expected an array of file path strings, got non-string entry null/],
    ["files non-array non-string", { files: 123 }, /Invalid files: expected an array of file path strings or a string, got 123/],
    ["files object", { files: {} }, /Invalid files: expected an array of file path strings or a string, got \{\}/],
    ["JSON array string with null", { files: '["/tmp/a", null]' }, /Invalid files: expected an array of file path strings, got non-string entry null/],
  ];

  for (const [label, over, pattern] of cases) {
    it(`rejects ${label} with a structured error and no CDP calls`, async () => {
      const res = await dispatchRequest(cdp, makeRequest({ method: "upload", ...over }));
      assert.ok(res.error, `expected an error for ${label}`);
      assert.match(res.error.message, pattern);
      assert.equal(res.result, undefined);
      assert.equal(recorded.length, 0, "invalid input must not issue CDP calls");
    });
  }

  it("keeps the missing-files error for an empty array", async () => {
    const res = await dispatchRequest(cdp, makeRequest({ method: "upload", files: [] }));
    assert.ok(res.error);
    assert.match(res.error.message, /Missing files parameter/);
    assert.equal(recorded.length, 0);
  });

  it("reports File not found for a valid-but-missing string path, no TypeError", async () => {
    const res = await dispatchRequest(
      cdp,
      makeRequest({ method: "upload", files: ["/nonexistent/bb-browser-test.bin"] }),
    );
    assert.ok(res.error);
    assert.match(res.error.message, /File not found/);
    assert.doesNotMatch(res.error.message, /TypeError|path\.resolve/);
    assert.equal(recorded.length, 0);
  });
});

// 1x1 transparent PNG
const SAMPLE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

function createDownloadMockCdp(
  tabManager: TabStateManager,
  recorded: RecordedCall[],
  onFetch?: () => void,
): CdpConnection {
  return {
    tabManager,
    ensurePageTarget: async () => ({
      id: "target-1234",
      type: "page",
      title: "Test",
      url: "http://example.com",
    }),
    sessionCommand: async <T = unknown>(
      _targetId: string,
      method: string,
      params: any = {},
    ): Promise<T> => {
      recorded.push({ method, params });
      if (method === "Page.getFrameTree") {
        onFetch?.();
        return { frameTree: { frame: { id: "frame-1" } } } as T;
      }
      if (method === "Network.loadNetworkResource") {
        return {
          resource: {
            success: true,
            httpStatusCode: 200,
            mimeType: "image/png",
            stream: "stream-1",
          },
        } as T;
      }
      if (method === "IO.read") {
        return { data: SAMPLE_PNG.toString("base64"), eof: true } as T;
      }
      return {} as T;
    },
    browserCommand: async <T = unknown>(): Promise<T> => ({} as T),
  } as unknown as CdpConnection;
}

describe("download daemon home symlink protection", () => {
  it("rejects symlinked ancestor pointing to BB_BROWSER_HOME with non-existent subdirectories", async (t) => {
    const base = mkdtempSync(join(tmpdir(), "bb-dl-symlink-"));
    const home = join(base, "bb-home");
    const link = join(base, "link-to-home");
    mkdirSync(home, { recursive: true });
    const prevHome = process.env.BB_BROWSER_HOME;
    try {
      try {
        symlinkSync(home, link, "dir");
      } catch {
        t.skip("symlink creation not permitted on this platform");
        return;
      }
      process.env.BB_BROWSER_HOME = home;
      const downloadCdp = createDownloadMockCdp(tabManager, recorded);

      const targets = [
        join(home, "daemon.json"),
        join(link, "new-subdir", "canary.png"),
        join(link, "a", "b", "c", "canary.png"),
      ];

      for (const targetPath of targets) {
        const res = await dispatchRequest(
          downloadCdp,
          makeRequest({ url: "http://127.0.0.1:8080/marker.png", path: targetPath }),
        );
        assert.ok(res.error, `expected error for ${targetPath}`);
        assert.match(res.error.message, /Refusing to write inside daemon home/);
        assert.equal(recorded.length, 0, "refused path must not issue CDP calls");
      }

      assert.equal(existsSync(join(home, "new-subdir")), false);
      assert.equal(existsSync(join(home, "a")), false);
      assert.equal(existsSync(join(home, "daemon.json")), false);
    } finally {
      if (prevHome === undefined) delete process.env.BB_BROWSER_HOME;
      else process.env.BB_BROWSER_HOME = prevHome;
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("rejects target inside non-existent BB_BROWSER_HOME via symlinked parent", async (t) => {
    const base = mkdtempSync(join(tmpdir(), "bb-dl-nonexistent-home-"));
    const realParent = join(base, "real-parent");
    const linkParent = join(base, "link-parent");
    const home = join(realParent, "bb-home");
    mkdirSync(realParent, { recursive: true });
    const prevHome = process.env.BB_BROWSER_HOME;
    try {
      try {
        symlinkSync(realParent, linkParent, "dir");
      } catch {
        t.skip("symlink creation not permitted on this platform");
        return;
      }
      process.env.BB_BROWSER_HOME = home;
      const downloadCdp = createDownloadMockCdp(tabManager, recorded);

      const targetPath = join(linkParent, "bb-home", "nested", "canary.png");
      const res = await dispatchRequest(
        downloadCdp,
        makeRequest({ url: "http://127.0.0.1:8080/marker.png", path: targetPath }),
      );
      assert.ok(res.error);
      assert.match(res.error.message, /Refusing to write inside daemon home/);
      assert.equal(recorded.length, 0);
      assert.equal(existsSync(home), false);
    } finally {
      if (prevHome === undefined) delete process.env.BB_BROWSER_HOME;
      else process.env.BB_BROWSER_HOME = prevHome;
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("re-verifies resolved parent after mkdirSync if a symlink is swapped mid-download", async (t) => {
    const base = mkdtempSync(join(tmpdir(), "bb-dl-toctou-"));
    const home = join(base, "bb-home");
    const stageDir = join(base, "stage");
    mkdirSync(home, { recursive: true });
    mkdirSync(stageDir, { recursive: true });
    const prevHome = process.env.BB_BROWSER_HOME;
    try {
      // Probe symlink permission up front.
      const probe = join(base, "probe-link");
      try {
        symlinkSync(home, probe, "dir");
        rmSync(probe, { force: true });
      } catch {
        t.skip("symlink creation not permitted on this platform");
        return;
      }

      process.env.BB_BROWSER_HOME = home;
      const targetPath = join(stageDir, "sub", "canary.png");
      const downloadCdp = createDownloadMockCdp(tabManager, recorded, () => {
        // Swap stageDir -> symlink to home while the image fetch is in flight.
        rmSync(stageDir, { recursive: true, force: true });
        symlinkSync(home, stageDir, "dir");
      });

      const res = await dispatchRequest(
        downloadCdp,
        makeRequest({ url: "http://127.0.0.1:8080/marker.png", path: targetPath }),
      );
      assert.ok(res.error);
      assert.match(res.error.message, /Refusing to write inside daemon home/);
      assert.equal(existsSync(join(home, "sub", "canary.png")), false);
    } finally {
      if (prevHome === undefined) delete process.env.BB_BROWSER_HOME;
      else process.env.BB_BROWSER_HOME = prevHome;
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("allows valid downloads to new subdirectories outside BB_BROWSER_HOME", async () => {
    const base = mkdtempSync(join(tmpdir(), "bb-dl-outside-"));
    const home = join(base, "bb-home");
    mkdirSync(home, { recursive: true });
    const prevHome = process.env.BB_BROWSER_HOME;
    try {
      process.env.BB_BROWSER_HOME = home;
      const downloadCdp = createDownloadMockCdp(tabManager, recorded);

      const outputPath = join(base, "bb-home-outside", "nested", "ok.png");
      const res = await dispatchRequest(
        downloadCdp,
        makeRequest({ url: "http://127.0.0.1:8080/marker.png", path: outputPath }),
      );
      assert.equal(res.error, undefined, `expected success, got: ${res.error?.message}`);
      assert.equal(res.result?.downloadedImage?.path, outputPath);
      assert.deepEqual(readFileSync(outputPath), SAMPLE_PNG);
    } finally {
      if (prevHome === undefined) delete process.env.BB_BROWSER_HOME;
      else process.env.BB_BROWSER_HOME = prevHome;
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("cleans up newly created parent directory on download failure and leaves no temp files", async () => {
    const base = mkdtempSync(join(tmpdir(), "bb-dl-cleanup-"));
    const home = join(base, "bb-home");
    mkdirSync(home, { recursive: true });
    const prevHome = process.env.BB_BROWSER_HOME;
    try {
      process.env.BB_BROWSER_HOME = home;
      const failCdp = {
        tabManager,
        ensurePageTarget: async () => ({
          id: "target-1234",
          type: "page",
          title: "Test",
          url: "http://127.0.0.1:8080/page",
        }),
        sessionCommand: async <T = unknown>(_targetId: string, method: string): Promise<T> => {
          if (method === "Network.loadNetworkResource") {
            return {
              resource: {
                success: false,
                netErrorName: "ERR_CONNECTION_REFUSED",
              },
            } as T;
          }
          return {} as T;
        },
        browserCommand: async <T = unknown>(): Promise<T> => ({} as T),
      } as unknown as CdpConnection;

      const outputPath = join(base, "should-not-remain", "fail.png");
      const res = await dispatchRequest(
        failCdp,
        makeRequest({ url: "http://127.0.0.1:8080/marker.png", path: outputPath }),
      );
      assert.ok(res.error);
      assert.equal(existsSync(outputPath), false);
      assert.equal(existsSync(join(base, "should-not-remain")), false);
    } finally {
      if (prevHome === undefined) delete process.env.BB_BROWSER_HOME;
      else process.env.BB_BROWSER_HOME = prevHome;
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("async upload, screenshot, and non-blocking fs checks", () => {
  it("maps missing files and directories cleanly in async upload validation", async () => {
    const base = mkdtempSync(join(tmpdir(), "bb-upload-async-"));
    try {
      const missingPath = join(base, "does-not-exist.txt");
      const missingRes = await dispatchRequest(cdp, {
        method: "upload",
        tabId: tab.shortId,
        ref: "0",
        files: [missingPath],
      } as Request);
      assert.match(missingRes.error?.message ?? "", /File not found:/);

      const dirRes = await dispatchRequest(cdp, {
        method: "upload",
        tabId: tab.shortId,
        ref: "0",
        files: [base],
      } as Request);
      assert.match(dirRes.error?.message ?? "", /Path is a directory, not a file:/);

      // Comma-separated string where one file exists as a whole path vs split list.
      const commaFile = join(base, "a,b.txt");
      writeFileSync(commaFile, "hello");
      const singleCommaRes = await dispatchRequest(cdp, {
        method: "upload",
        tabId: tab.shortId,
        ref: "0",
        files: commaFile,
      } as Request);
      // Validation passes and proceeds to ref lookup (which fails since ref 0 is not registered).
      assert.match(singleCommaRes.error?.message ?? "", /Unknown ref: 0/);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("writes screenshots asynchronously to PINIX_HOME/data/browser/screenshots", async () => {
    const base = mkdtempSync(join(tmpdir(), "bb-screenshot-async-"));
    const prevPinixHome = process.env.PINIX_HOME;
    try {
      process.env.PINIX_HOME = base;
      const shotCdp = {
        tabManager,
        ensurePageTarget: async () => ({
          id: "target-1234",
          type: "page",
          title: "Test",
          url: "http://example.com",
        }),
        sessionCommand: async <T = unknown>(_targetId: string, method: string): Promise<T> => {
          if (method === "Page.captureScreenshot") {
            return { data: SAMPLE_PNG.toString("base64") } as T;
          }
          if (method === "Runtime.evaluate") {
            return { result: { value: "visible" } } as T;
          }
          return {} as T;
        },
        evaluate: async <T = unknown>(): Promise<T> => "visible" as T,
        browserCommand: async <T = unknown>(): Promise<T> => ({} as T),
      } as unknown as CdpConnection;

      const res = await dispatchRequest(shotCdp, {
        method: "screenshot",
        tabId: tab.shortId,
      } as Request);
      assert.equal(res.error, undefined, `unexpected screenshot error: ${res.error?.message}`);
      const uri = String(res.result?.path ?? "");
      assert.match(uri, /^pinix:\/\/browser\/screenshots\/\d+\.png$/);
      const filename = uri.split("/").pop()!;
      const savedPath = join(base, "data", "browser", "screenshots", filename);
      assert.deepEqual(readFileSync(savedPath), SAMPLE_PNG);
    } finally {
      if (prevPinixHome === undefined) delete process.env.PINIX_HOME;
      else process.env.PINIX_HOME = prevPinixHome;
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("contains no blocking writeFileSync or renameSync calls in command-dispatch.ts", () => {
    const srcPath = join(dirname(fileURLToPath(import.meta.url)), "..", "command-dispatch.ts");
    const source = readFileSync(srcPath, "utf8");
    assert.equal(/\bwriteFileSync\b/.test(source), false, "writeFileSync must not remain in command-dispatch.ts");
    assert.equal(/\brenameSync\b/.test(source), false, "renameSync must not remain in command-dispatch.ts");
    assert.equal(/\bmkdirSync\b/.test(source), false, "mkdirSync must not remain in command-dispatch.ts");
    assert.equal(/\bstatSync\b/.test(source), false, "statSync must not remain in command-dispatch.ts");
    assert.equal(/\bexistsSync\b/.test(source), false, "existsSync must not remain in command-dispatch.ts");
  });
});

describe("Hub upload path confinement and BB_BROWSER_HOME protection", () => {
  it("blocks absolute paths, traversals, escaping symlinks, and BB_BROWSER_HOME for Hub upload while allowing uploads root", async (t) => {
    const base = mkdtempSync(join(tmpdir(), "bb-hub-upload-"));
    const pinixHome = join(base, "pinix-home");
    const bbHome = join(base, "bb-home");
    const uploadsDir = join(pinixHome, "data", "browser", "uploads");
    mkdirSync(uploadsDir, { recursive: true });
    mkdirSync(bbHome, { recursive: true });

    const outsideCanary = join(base, "outside-secret.txt");
    const homeCanary = join(bbHome, "daemon.json");
    const allowedFile = join(uploadsDir, "allowed.txt");
    writeFileSync(outsideCanary, "outside-secret");
    writeFileSync(homeCanary, '{"token":"secret"}');
    writeFileSync(allowedFile, "hello-upload");

    const prevPinix = process.env.PINIX_HOME;
    const prevBb = process.env.BB_BROWSER_HOME;
    const prevSensitive = process.env.BB_ALLOW_SENSITIVE_REMOTE;

    try {
      process.env.PINIX_HOME = pinixHome;
      process.env.BB_BROWSER_HOME = bbHome;
      process.env.BB_ALLOW_SENSITIVE_REMOTE = "1";

      const uploadRecorded: RecordedCall[] = [];
      const uploadCdp = {
        tabManager,
        ensurePageTarget: async () => ({
          id: "target-1234",
          type: "page",
          title: "Test",
          url: "https://example.com",
        }),
        pageCommand: async <T = unknown>(_targetId: string, method: string, params: any = {}): Promise<T> => {
          uploadRecorded.push({ method, params });
          if (method === "DOM.getDocument") return { root: { nodeId: 1 } } as T;
          if (method === "DOM.querySelectorAll") return { nodeIds: [42] } as T;
          if (method === "DOM.describeNode") return { node: { backendNodeId: 99 } } as T;
          return {} as T;
        },
        sessionCommand: async <T = unknown>(_targetId: string, method: string, params: any = {}): Promise<T> => {
          uploadRecorded.push({ method, params });
          return {} as T;
        },
        browserCommand: async <T = unknown>(): Promise<T> => ({} as T),
      } as unknown as CdpConnection;

      // 1. Absolute outside path rejected with zero CDP calls.
      const absRes = await dispatchRequest(
        uploadCdp,
        makeRequest({ method: "upload", selector: "input[type=file]", files: [outsideCanary] }),
        { source: "hub" },
      );
      assert.ok(absRes.error);
      assert.match(absRes.error.message, /Absolute upload paths are not allowed/);
      assert.equal(uploadRecorded.length, 0);

      // 2. Relative traversal escaping uploads root rejected with zero CDP calls.
      const travRes = await dispatchRequest(
        uploadCdp,
        makeRequest({ method: "upload", selector: "input[type=file]", files: ["../../../../outside-secret.txt"] }),
        { source: "hub" },
      );
      assert.ok(travRes.error);
      assert.match(travRes.error.message, /Path escapes root/);
      assert.equal(uploadRecorded.length, 0);

      // 3. Symlink inside uploads root pointing outside rejected with zero CDP calls.
      const escapeLink = join(uploadsDir, "escape.txt");
      let symlinksSupported = true;
      try {
        symlinkSync(outsideCanary, escapeLink);
      } catch {
        symlinksSupported = false;
      }
      if (symlinksSupported) {
        const symRes = await dispatchRequest(
          uploadCdp,
          makeRequest({ method: "upload", selector: "input[type=file]", files: ["escape.txt"] }),
          { source: "hub" },
        );
        assert.ok(symRes.error);
        assert.match(symRes.error.message, /Path escapes/);
        assert.equal(uploadRecorded.length, 0);
      }

      // 4. Local CLI upload must also refuse BB_BROWSER_HOME files.
      const cliHomeRes = await dispatchRequest(
        uploadCdp,
        makeRequest({ method: "upload", selector: "input[type=file]", files: [homeCanary] }),
        { source: "cli" },
      );
      assert.ok(cliHomeRes.error);
      assert.match(cliHomeRes.error.message, /Refusing to read inside daemon home/);
      assert.equal(uploadRecorded.length, 0);

      // 5. Valid relative file inside Hub uploads root succeeds and passes canonical path.
      const okRes = await dispatchRequest(
        uploadCdp,
        makeRequest({ method: "upload", selector: "input[type=file]", files: ["allowed.txt"] }),
        { source: "hub" },
      );
      assert.equal(okRes.error, undefined, `expected Hub upload inside uploads root to succeed: ${okRes.error?.message}`);
      const setFilesCall = uploadRecorded.find((c) => c.method === "DOM.setFileInputFiles");
      assert.ok(setFilesCall, "expected DOM.setFileInputFiles to be called");
      assert.equal(setFilesCall.params.files.length, 1);
      assert.ok(String(setFilesCall.params.files[0]).endsWith("allowed.txt"));

      if (!symlinksSupported) {
        t.diagnostic("symlink sub-check skipped on this platform");
      }
    } finally {
      if (prevPinix === undefined) delete process.env.PINIX_HOME;
      else process.env.PINIX_HOME = prevPinix;
      if (prevBb === undefined) delete process.env.BB_BROWSER_HOME;
      else process.env.BB_BROWSER_HOME = prevBb;
      if (prevSensitive === undefined) delete process.env.BB_ALLOW_SENSITIVE_REMOTE;
      else process.env.BB_ALLOW_SENSITIVE_REMOTE = prevSensitive;
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("Hub download artifact directory containment", () => {
  it("confines Hub download <url> and download wait inside PINIX_HOME/data/browser/downloads", async () => {
    const base = mkdtempSync(join(tmpdir(), "bb-hub-download-"));
    const pinixHome = join(base, "pinix-home");
    const bbHome = join(base, "bb-home");
    const downloadsDir = join(pinixHome, "data", "browser", "downloads");
    mkdirSync(downloadsDir, { recursive: true });
    mkdirSync(bbHome, { recursive: true });

    const outsideCanary = join(base, "outside-download.png");
    const prevPinix = process.env.PINIX_HOME;
    const prevBb = process.env.BB_BROWSER_HOME;
    const prevSensitive = process.env.BB_ALLOW_SENSITIVE_REMOTE;

    try {
      process.env.PINIX_HOME = pinixHome;
      process.env.BB_BROWSER_HOME = bbHome;
      process.env.BB_ALLOW_SENSITIVE_REMOTE = "1";

      const downloadCdp = createDownloadMockCdp(tabManager, recorded);

      // 1. Absolute path rejected for Hub download <url>.
      const absRes = await dispatchRequest(
        downloadCdp,
        makeRequest({ url: "https://example.com/canary.png", path: outsideCanary }),
        { source: "hub", resolveAddresses: async () => ["93.184.216.34"] },
      );
      assert.ok(absRes.error);
      assert.match(absRes.error.message, /Absolute output paths are not allowed/);
      assert.equal(existsSync(outsideCanary), false);
      assert.equal(recorded.length, 0);

      // 2. Traversal path rejected for Hub download <url>.
      const travRes = await dispatchRequest(
        downloadCdp,
        makeRequest({ url: "https://example.com/canary.png", path: "../../../../escaped.png" }),
        { source: "hub", resolveAddresses: async () => ["93.184.216.34"] },
      );
      assert.ok(travRes.error);
      assert.match(travRes.error.message, /Path escapes root/);
      assert.equal(recorded.length, 0);

      // 3. Absolute path rejected for Hub download wait.
      const waitRes = await dispatchRequest(
        downloadCdp,
        makeRequest({ action: "wait", path: outsideCanary }),
        { source: "hub" },
      );
      assert.ok(waitRes.error);
      assert.match(waitRes.error.message, /Absolute output paths are not allowed/);
      assert.equal(recorded.length, 0);

      // 4. Safe relative path inside Hub downloads root succeeds.
      const okRes = await dispatchRequest(
        downloadCdp,
        makeRequest({ url: "https://example.com/canary.png", path: "nested/safe.png" }),
        { source: "hub", resolveAddresses: async () => ["93.184.216.34"] },
      );
      assert.equal(okRes.error, undefined, `expected relative Hub download to succeed: ${okRes.error?.message}`);
      const expectedPath = join(downloadsDir, "nested", "safe.png");
      assert.equal(existsSync(expectedPath), true);
      assert.deepEqual(readFileSync(expectedPath), SAMPLE_PNG);
    } finally {
      if (prevPinix === undefined) delete process.env.PINIX_HOME;
      else process.env.PINIX_HOME = prevPinix;
      if (prevBb === undefined) delete process.env.BB_BROWSER_HOME;
      else process.env.BB_BROWSER_HOME = prevBb;
      if (prevSensitive === undefined) delete process.env.BB_ALLOW_SENSITIVE_REMOTE;
      else process.env.BB_ALLOW_SENSITIVE_REMOTE = prevSensitive;
      rmSync(base, { recursive: true, force: true });
    }
  });
});

