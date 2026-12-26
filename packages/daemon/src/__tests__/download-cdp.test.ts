import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { TabStateManager } from "../tab-state.js";
import { dispatchRequest } from "../command-dispatch.js";
import type { CdpConnection } from "../cdp-connection.js";

function createFakeDownloadCdp() {
  const tabManager = new TabStateManager();
  const targetId = "target-dl-1";
  const tab = tabManager.addTab(targetId);
  tab.refs["7"] = {
    role: "link",
    name: "Download CSV",
    tagName: "a",
    backendDOMNodeId: 77,
    rootChain: [],
  };

  let onClick: (() => void) | undefined;

  const cdp = {
    tabManager,
    ensurePageTarget: async () => ({ id: targetId, url: "https://example.com", title: "Example" }),
    sessionCommand: async (_tid: string, method: string, params?: Record<string, unknown>) => {
      if (method === "DOM.resolveNode") {
        return { object: { objectId: "obj-77" } };
      }
      if (method === "Runtime.callFunctionOn") {
        const fn = String(params?.functionDeclaration ?? "");
        if (fn.includes("currentSrc")) {
          // Non-image ref (e.g. <a download>) has no currentSrc / src
          return { result: { value: "" } };
        }
        return {
          result: {
            value: {
              ok: true,
              x: 100,
              y: 100,
              hitIsContent: false,
            },
          },
        };
      }
      if (method === "DOM.scrollIntoViewIfNeeded" || method === "Page.bringToFront") {
        return {};
      }
      if (method === "Input.dispatchMouseEvent") {
        if (params?.type === "mouseReleased" && onClick) {
          onClick();
        }
        return {};
      }
      return {};
    },
    evaluate: async () => ({}),
    browserCommand: async () => ({}),
    pageCommand: async () => ({}),
  } as unknown as CdpConnection;

  return {
    cdp,
    tabManager,
    targetId,
    setOnClick(fn: () => void) {
      onClick = fn;
    },
  };
}

describe("CDP browser downloads (TabStateManager + dispatch)", () => {
  it("tracks downloadWillBegin/downloadProgress, supports download list and wait, and handles >10 MiB files", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "bb-dl-test-"));
    try {
      const stagingDir = path.join(tmpDir, "staging");
      const outPath = path.join(tmpDir, "nested", "large.bin");
      await writeFile(path.join(tmpDir, "keep"), "ok");

      const { cdp, tabManager } = createFakeDownloadCdp();

      // Simulate a >10 MiB download (11 MiB) in staging
      const guid = "guid-large-1";
      const stagedFile = path.join(tmpDir, guid);
      const largePayload = Buffer.alloc(11 * 1024 * 1024, 0x41);
      await writeFile(stagedFile, largePayload);

      const entry = tabManager.recordDownloadWillBegin({
        guid,
        url: "https://example.com/large.bin",
        suggestedFilename: "large.bin",
        stagingPath: stagedFile,
      });
      tabManager.updateDownloadProgress({
        guid,
        totalBytes: largePayload.length,
        receivedBytes: largePayload.length,
        state: "completed",
      });

      const listRes = await dispatchRequest(cdp, {
        method: "download",
        action: "list",
      });
      assert.equal(listRes.error, undefined);
      assert.equal(listRes.result?.downloads?.length, 1);
      assert.equal(listRes.result?.downloads?.[0].guid, guid);
      assert.equal(listRes.result?.downloads?.[0].state, "completed");

      const waitRes = await dispatchRequest(cdp, {
        method: "download",
        action: "wait",
        path: outPath,
        since: entry.seq - 1,
        timeoutMs: 5000,
      });
      assert.equal(waitRes.error, undefined);
      assert.equal(waitRes.result?.downloadedFile?.path, outPath);
      assert.equal(waitRes.result?.downloadedFile?.bytes, largePayload.length);
      assert.equal(waitRes.result?.downloadedFile?.suggestedFilename, "large.bin");

      const written = await readFile(outPath);
      assert.equal(written.length, largePayload.length);
      void stagingDir;
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports click-and-await download <ref> <path> for non-image refs", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "bb-dl-click-"));
    try {
      const stagedFile = path.join(tmpDir, "guid-click-1");
      const outPath = path.join(tmpDir, "report.csv");
      await writeFile(stagedFile, "id,name\n1,alice\n", "utf8");

      const { cdp, tabManager, setOnClick } = createFakeDownloadCdp();
      setOnClick(() => {
        tabManager.recordDownloadWillBegin({
          guid: "guid-click-1",
          url: "https://example.com/report.csv",
          suggestedFilename: "report.csv",
          stagingPath: stagedFile,
        });
        tabManager.updateDownloadProgress({
          guid: "guid-click-1",
          totalBytes: 16,
          receivedBytes: 16,
          state: "completed",
        });
      });

      const res = await dispatchRequest(cdp, {
        method: "download",
        ref: "7",
        path: outPath,
        timeoutMs: 5000,
      });
      assert.equal(res.error, undefined);
      assert.equal(res.result?.downloadedFile?.path, outPath);
      assert.equal(res.result?.downloadedFile?.suggestedFilename, "report.csv");
      assert.equal(await readFile(outPath, "utf8"), "id,name\n1,alice\n");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces BB_BROWSER_HOME write guard on download wait", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "bb-dl-guard-"));
    const prevHome = process.env.BB_BROWSER_HOME;
    try {
      process.env.BB_BROWSER_HOME = tmpDir;
      const { cdp } = createFakeDownloadCdp();
      const res = await dispatchRequest(cdp, {
        method: "download",
        action: "wait",
        path: path.join(tmpDir, "evil.bin"),
      });
      assert.match(res.error?.message ?? "", /Refusing to write inside daemon home/);
    } finally {
      if (prevHome === undefined) delete process.env.BB_BROWSER_HOME;
      else process.env.BB_BROWSER_HOME = prevHome;
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("fails pending download waiters cleanly when Chrome disconnects", async () => {
    const tm = new TabStateManager();
    const waitPromise = tm.waitForDownload({ sinceSeq: 0, timeoutMs: 30_000 });
    tm.failAllDownloadWaiters("Chrome disconnected");
    await assert.rejects(waitPromise, /Chrome disconnected/);
  });
});
