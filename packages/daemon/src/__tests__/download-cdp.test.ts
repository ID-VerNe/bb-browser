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

  it("advances across two completed downloads on repeated download wait calls", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "bb-dl-repeat-"));
    try {
      const staged1 = path.join(tmpDir, "guid-1");
      const staged2 = path.join(tmpDir, "guid-2");
      const out1 = path.join(tmpDir, "first.txt");
      const out2 = path.join(tmpDir, "second.txt");
      await writeFile(staged1, "first-file", "utf8");
      await writeFile(staged2, "second-file", "utf8");

      const { cdp, tabManager } = createFakeDownloadCdp();
      tabManager.recordDownloadWillBegin({
        guid: "guid-1",
        url: "https://example.com/1.txt",
        suggestedFilename: "first.txt",
        stagingPath: staged1,
      });
      tabManager.updateDownloadProgress({ guid: "guid-1", state: "completed", totalBytes: 10, receivedBytes: 10 });

      tabManager.recordDownloadWillBegin({
        guid: "guid-2",
        url: "https://example.com/2.txt",
        suggestedFilename: "second.txt",
        stagingPath: staged2,
      });
      tabManager.updateDownloadProgress({ guid: "guid-2", state: "completed", totalBytes: 11, receivedBytes: 11 });

      const first = await dispatchRequest(cdp, {
        method: "download",
        action: "wait",
        path: out1,
        since: 0,
        timeoutMs: 5000,
      });
      assert.equal(first.error, undefined);
      assert.equal(first.result?.downloadedFile?.guid, "guid-1");
      assert.equal(await readFile(out1, "utf8"), "first-file");

      const second = await dispatchRequest(cdp, {
        method: "download",
        action: "wait",
        path: out2,
        since: 0,
        timeoutMs: 5000,
      });
      assert.equal(second.error, undefined);
      assert.equal(second.result?.downloadedFile?.guid, "guid-2");
      assert.equal(await readFile(out2, "utf8"), "second-file");

      // download list still retains both historical records with stagingPath cleared
      const listed = await dispatchRequest(cdp, { method: "download", action: "list" });
      assert.equal(listed.result?.downloads?.length, 2);
      assert.equal(listed.result?.downloads?.[0].stagingPath, undefined);
      assert.equal(listed.result?.downloads?.[1].stagingPath, undefined);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("awaits a new download on a second download wait instead of re-reading a moved file", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "bb-dl-next-"));
    try {
      const staged1 = path.join(tmpDir, "guid-a");
      const staged2 = path.join(tmpDir, "guid-b");
      const out1 = path.join(tmpDir, "a.txt");
      const out2 = path.join(tmpDir, "b.txt");
      await writeFile(staged1, "alpha", "utf8");
      await writeFile(staged2, "beta", "utf8");

      const { cdp, tabManager } = createFakeDownloadCdp();
      tabManager.recordDownloadWillBegin({
        guid: "guid-a",
        url: "https://example.com/a.txt",
        suggestedFilename: "a.txt",
        stagingPath: staged1,
      });
      tabManager.updateDownloadProgress({ guid: "guid-a", state: "completed", totalBytes: 5, receivedBytes: 5 });

      const first = await dispatchRequest(cdp, {
        method: "download",
        action: "wait",
        path: out1,
        since: 0,
        timeoutMs: 5000,
      });
      assert.equal(first.error, undefined);
      assert.equal(first.result?.downloadedFile?.guid, "guid-a");

      // Second wait must block until a brand new download completes.
      const secondPromise = dispatchRequest(cdp, {
        method: "download",
        action: "wait",
        path: out2,
        since: 0,
        timeoutMs: 5000,
      });

      setTimeout(() => {
        tabManager.recordDownloadWillBegin({
          guid: "guid-b",
          url: "https://example.com/b.txt",
          suggestedFilename: "b.txt",
          stagingPath: staged2,
        });
        tabManager.updateDownloadProgress({ guid: "guid-b", state: "completed", totalBytes: 4, receivedBytes: 4 });
      }, 20);

      const second = await secondPromise;
      assert.equal(second.error, undefined);
      assert.equal(second.result?.downloadedFile?.guid, "guid-b");
      assert.equal(await readFile(out2, "utf8"), "beta");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("claims distinct downloads for concurrent waiters and releases claim on failed move", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "bb-dl-concurrent-"));
    try {
      const tm = new TabStateManager();
      const w1 = tm.waitForDownload({ sinceSeq: 0, timeoutMs: 5000 });
      const w2 = tm.waitForDownload({ sinceSeq: 0, timeoutMs: 5000 });

      tm.recordDownloadWillBegin({ guid: "g1", url: "https://example.com/1", suggestedFilename: "1.bin", stagingPath: "/tmp/1" });
      tm.updateDownloadProgress({ guid: "g1", state: "completed" });

      tm.recordDownloadWillBegin({ guid: "g2", url: "https://example.com/2", suggestedFilename: "2.bin", stagingPath: "/tmp/2" });
      tm.updateDownloadProgress({ guid: "g2", state: "completed" });

      const [r1, r2] = await Promise.all([w1, w2]);
      assert.equal(r1.guid, "g1");
      assert.equal(r2.guid, "g2");

      // Failed move retry: if destination parent is a regular file, move fails and claim is released.
      const { cdp, tabManager } = createFakeDownloadCdp();
      const staged = path.join(tmpDir, "guid-retry");
      const blocker = path.join(tmpDir, "not-a-dir");
      const goodOut = path.join(tmpDir, "good.txt");
      await writeFile(staged, "retry-payload", "utf8");
      await writeFile(blocker, "blocker", "utf8");

      tabManager.recordDownloadWillBegin({
        guid: "guid-retry",
        url: "https://example.com/retry.txt",
        suggestedFilename: "retry.txt",
        stagingPath: staged,
      });
      tabManager.updateDownloadProgress({ guid: "guid-retry", state: "completed" });

      const failed = await dispatchRequest(cdp, {
        method: "download",
        action: "wait",
        path: path.join(blocker, "child.txt"),
        since: 0,
        timeoutMs: 5000,
      });
      assert.ok(failed.error, "expected failed move when parent path is a file");

      const retried = await dispatchRequest(cdp, {
        method: "download",
        action: "wait",
        path: goodOut,
        since: 0,
        timeoutMs: 5000,
      });
      assert.equal(retried.error, undefined);
      assert.equal(retried.result?.downloadedFile?.guid, "guid-retry");
      assert.equal(await readFile(goodOut, "utf8"), "retry-payload");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
