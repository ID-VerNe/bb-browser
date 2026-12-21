/**
 * Unit & Contract tests for bb-browser upload command.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  getCommand,
  commandToJsonSchema,
  type RefInfo,
} from "@bb-browser/shared";
import { TabStateManager, type TabState } from "../tab-state.js";
import { dispatchRequest } from "../command-dispatch.js";
import type { CdpConnection } from "../cdp-connection.js";

describe("Upload Command Contract & Registry Tests", () => {
  it("COMMANDS registry contains upload command in interact group", () => {
    const cmd = getCommand("upload");
    assert.ok(cmd, "upload command should be registered");
    assert.equal(cmd?.group, "interact");
    assert.equal(cmd?.requiresTab, true);
    assert.ok(cmd?.params.files, "should have files param");
    assert.ok(cmd?.params.tab, "should have tab param");
  });

  it("commandToJsonSchema generates valid schema for upload", () => {
    const cmd = getCommand("upload")!;
    const schemaStr = commandToJsonSchema(cmd);
    const schema = JSON.parse(schemaStr);
    assert.equal(schema.type, "object");
    assert.ok(schema.properties.files);
    assert.ok(schema.properties.ref);
    assert.ok(schema.properties.selector);
  });

  it("TabState records upload action and preserves detail fields", () => {
    const manager = new TabStateManager();
    const tab = manager.addTab("target-test");
    const session = manager.traceStart();

    const seq = tab.recordAction({
      action: "upload",
      ref: 5,
      selector: "input[type=file]",
      text: "photo.jpg, doc.pdf",
    });

    assert.ok(seq > 0);
    assert.equal(tab.lastActionSeq, seq);

    const timeline = session.timeline;
    const uploadEntry = timeline.find((e) => e.type === "action" && e.action === "upload");
    assert.ok(uploadEntry, "upload action should be recorded in trace timeline");
    if (uploadEntry && uploadEntry.type === "action") {
      assert.equal(uploadEntry.ref, 5);
      assert.equal(uploadEntry.selector, "input[type=file]");
      assert.equal(uploadEntry.text, "photo.jpg, doc.pdf");
    }

    manager.traceStop();
  });
});

describe("dispatchRequest upload handler", () => {
  let tempDir: string;
  let tempFile1: string;
  let tempFile2: string;
  let tabManager: TabStateManager;
  let tab: TabState;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-upload-test-"));
    tempFile1 = path.join(tempDir, "sample1.txt");
    tempFile2 = path.join(tempDir, "sample2.png");
    fs.writeFileSync(tempFile1, "hello upload 1");
    fs.writeFileSync(tempFile2, "fake png content");

    tabManager = new TabStateManager();
    tab = tabManager.addTab("target-1234");
  });

  afterEach(() => {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  function createMockCdp(recordedCalls: Array<{ method: string; params: any }>): CdpConnection {
    return {
      tabManager,
      ensurePageTarget: async () => {
        return { id: "target-1234", type: "page", title: "Test", url: "http://example.com" };
      },
      sessionCommand: async <T = unknown>(targetId: string, method: string, params: any = {}): Promise<T> => {
        recordedCalls.push({ method, params });
        if (method === "DOM.setFileInputFiles") {
          if (params.backendNodeId === 6666) {
            throw new Error("Protocol error (DOM.setFileInputFiles): Node is not a file input element");
          }
          return {} as T;
        }
        if (method === "DOM.resolveNode") {
          return { object: { objectId: "mock-obj-1" } } as T;
        }
        if (method === "Runtime.callFunctionOn") {
          if (params.objectId === "mock-container-obj") {
            return { result: { objectId: "mock-resolved-input-obj" } } as T;
          }
          return { result: {} } as T;
        }
        if (method === "DOM.describeNode") {
          if (params.objectId === "mock-resolved-input-obj") {
            return { node: { backendNodeId: 8888 } } as T;
          }
          return { node: { backendNodeId: 999 } } as T;
        }
        return {} as T;
      },
      pageCommand: async <T = unknown>(targetId: string, method: string, params: any = {}): Promise<T> => {
        recordedCalls.push({ method, params });
        if (method === "DOM.getDocument") {
          return { root: { nodeId: 1 } } as T;
        }
        if (method === "DOM.querySelectorAll") {
          if (params.selector === "#missing-input") {
            return { nodeIds: [] } as T;
          }
          return { nodeIds: [10] } as T;
        }
        if (method === "DOM.describeNode") {
          return { node: { backendNodeId: 999 } } as T;
        }
        return {} as T;
      },
    } as unknown as CdpConnection;
  }

  it("fails when files parameter is missing or empty", async () => {
    const calls: Array<{ method: string; params: any }> = [];
    const cdp = createMockCdp(calls);

    const res = await dispatchRequest(cdp, {
      method: "upload",
      tabId: tab.shortId,
      ref: "1",
      files: [],
    });

    assert.ok(res.error, "Should return error");
    assert.match(res.error!.message, /Missing files parameter/);
  });

  it("fails when specified file does not exist", async () => {
    const calls: Array<{ method: string; params: any }> = [];
    const cdp = createMockCdp(calls);

    const nonExistent = path.join(tempDir, "non_existent_file.bin");
    const res = await dispatchRequest(cdp, {
      method: "upload",
      tabId: tab.shortId,
      ref: "1",
      files: [nonExistent],
    });

    assert.ok(res.error, "Should return error for missing file");
    assert.match(res.error!.message, /File not found/);
  });

  it("fails when neither ref nor selector is provided", async () => {
    const calls: Array<{ method: string; params: any }> = [];
    const cdp = createMockCdp(calls);

    const res = await dispatchRequest(cdp, {
      method: "upload",
      tabId: tab.shortId,
      files: [tempFile1],
    });

    assert.ok(res.error);
    assert.match(res.error!.message, /Missing ref or selector parameter/);
  });

  it("successfully uploads using snapshot ref with backendDOMNodeId", async () => {
    const calls: Array<{ method: string; params: any }> = [];
    const cdp = createMockCdp(calls);

    // Prepopulate ref in tab
    tab.refs["3"] = {
      backendDOMNodeId: 777,
      role: "button",
      name: "Upload Photo",
      tagName: "input",
    } as RefInfo;

    const res = await dispatchRequest(cdp, {
      method: "upload",
      tabId: tab.shortId,
      ref: "@3",
      files: [tempFile1, tempFile2],
    });

    assert.ifError(res.error);
    assert.ok(res.result);
    assert.equal(res.result.tab, tab.shortId);
    assert.equal(res.result.files?.length, 2);

    const uploadCall = calls.find((c) => c.method === "DOM.setFileInputFiles");
    assert.ok(uploadCall, "DOM.setFileInputFiles should be invoked");
    assert.equal(uploadCall?.params.backendNodeId, 777);
    assert.deepEqual(uploadCall?.params.files, [
      path.resolve(tempFile1),
      path.resolve(tempFile2),
    ]);
  });

  it("successfully uploads using CSS selector", async () => {
    const calls: Array<{ method: string; params: any }> = [];
    const cdp = createMockCdp(calls);

    const res = await dispatchRequest(cdp, {
      method: "upload",
      tabId: tab.shortId,
      selector: "input[type='file']",
      files: [tempFile1],
    });

    assert.ifError(res.error);
    assert.ok(res.result);

    const queryCall = calls.find((c) => c.method === "DOM.querySelectorAll");
    assert.ok(queryCall);
    assert.equal(queryCall?.params.selector, "input[type='file']");
    assert.equal(res.result.selectorMatches, 1);
    assert.equal(res.result.selectorIndex, 0);

    const uploadCall = calls.find((c) => c.method === "DOM.setFileInputFiles");
    assert.ok(uploadCall);
    assert.equal(uploadCall?.params.backendNodeId, 999);
    assert.deepEqual(uploadCall?.params.files, [path.resolve(tempFile1)]);
  });

  it("fails when CSS selector finds no element", async () => {
    const calls: Array<{ method: string; params: any }> = [];
    const cdp = createMockCdp(calls);

    const res = await dispatchRequest(cdp, {
      method: "upload",
      tabId: tab.shortId,
      selector: "#missing-input",
      files: [tempFile1],
    });

    assert.ok(res.error);
    assert.match(res.error!.message, /Element not found for selector: #missing-input/);
  });

  it("treats non-numeric ref string without snapshot entry as CSS selector fallback", async () => {
    const calls: Array<{ method: string; params: any }> = [];
    const cdp = createMockCdp(calls);

    const res = await dispatchRequest(cdp, {
      method: "upload",
      tabId: tab.shortId,
      ref: "input[type='file']",
      files: [tempFile1],
    });

    assert.ifError(res.error);
    assert.ok(res.result);

    const uploadCall = calls.find((c) => c.method === "DOM.setFileInputFiles");
    assert.ok(uploadCall);
    assert.equal(uploadCall?.params.backendNodeId, 999);
  });

  it("fails when specified path is a directory, not a file", async () => {
    const calls: Array<{ method: string; params: any }> = [];
    const cdp = createMockCdp(calls);

    const res = await dispatchRequest(cdp, {
      method: "upload",
      tabId: tab.shortId,
      selector: "input[type='file']",
      files: [tempDir],
    });

    assert.ok(res.error);
    assert.match(res.error!.message, /Path is a directory, not a file/);
  });

  it("parses multiple files from comma-separated string", async () => {
    const calls: Array<{ method: string; params: any }> = [];
    const cdp = createMockCdp(calls);

    const res = await dispatchRequest(cdp, {
      method: "upload",
      tabId: tab.shortId,
      selector: "input[type='file']",
      files: `${tempFile1}, ${tempFile2}`,
    });

    assert.ifError(res.error);
    assert.ok(res.result);
    assert.equal(res.result.files?.length, 2);
    const uploadCall = calls.find((c) => c.method === "DOM.setFileInputFiles");
    assert.equal(uploadCall?.params.files.length, 2);
  });

  it("parses multiple files from JSON array string", async () => {
    const calls: Array<{ method: string; params: any }> = [];
    const cdp = createMockCdp(calls);

    const res = await dispatchRequest(cdp, {
      method: "upload",
      tabId: tab.shortId,
      selector: "input[type='file']",
      files: JSON.stringify([tempFile1, tempFile2]),
    });

    assert.ifError(res.error);
    assert.ok(res.result);
    assert.equal(res.result.files?.length, 2);
    const uploadCall = calls.find((c) => c.method === "DOM.setFileInputFiles");
    assert.equal(uploadCall?.params.files.length, 2);
  });

  it("auto-resolves hidden input[type=file] when target is a container or label", async () => {
    const calls: Array<{ method: string; params: any }> = [];
    const cdp = createMockCdp(calls);

    // Override resolveNode for this test to return mock-container-obj
    const originalSessionCommand = cdp.sessionCommand.bind(cdp);
    cdp.sessionCommand = async <T = unknown>(targetId: string, method: string, params: any = {}): Promise<T> => {
      if (method === "DOM.resolveNode" && params.backendNodeId === 555) {
        calls.push({ method, params });
        return { object: { objectId: "mock-container-obj" } } as T;
      }
      return originalSessionCommand<T>(targetId, method, params);
    };

    // Prepopulate ref in tab pointing to container with backendDOMNodeId 555
    tab.refs["15"] = {
      backendDOMNodeId: 555,
      role: "button",
      name: "Upload Area",
      tagName: "div",
    } as RefInfo;

    const res = await dispatchRequest(cdp, {
      method: "upload",
      tabId: tab.shortId,
      ref: "@15",
      files: [tempFile1],
    });

    assert.ifError(res.error);
    assert.ok(res.result);

    const uploadCall = calls.find((c) => c.method === "DOM.setFileInputFiles");
    assert.ok(uploadCall);
    // Should have resolved to 8888 (from Runtime.callFunctionOn + describeNode)
    assert.equal(uploadCall?.params.backendNodeId, 8888);
  });

  it("returns structured error when DOM.setFileInputFiles throws protocol error", async () => {
    const calls: Array<{ method: string; params: any }> = [];
    const cdp = createMockCdp(calls);

    tab.refs["20"] = {
      backendDOMNodeId: 6666, // triggers protocol error in mock
      role: "button",
      name: "Invalid Target",
      tagName: "div",
    } as RefInfo;

    const res = await dispatchRequest(cdp, {
      method: "upload",
      tabId: tab.shortId,
      ref: "@20",
      files: [tempFile1],
    });

    assert.ok(res.error);
    assert.match(res.error!.message, /Node is not a file input element/);
  });

  it("returns structured error when ref is unknown numeric ref", async () => {
    const calls: Array<{ method: string; params: any }> = [];
    const cdp = createMockCdp(calls);

    const res = await dispatchRequest(cdp, {
      method: "upload",
      tabId: tab.shortId,
      ref: "@9999", // not in tab.refs
      files: [tempFile1],
    });

    assert.ok(res.error);
    assert.match(res.error!.message, /Unknown ref: 9999/);
  });

  /** Mock a selector that resolves to two file inputs (backendNodeIds 111 and 222). */
  function mockTwoFileInputs(
    cdp: CdpConnection,
    calls: Array<{ method: string; params: any }>,
  ): void {
    const originalPageCommand = cdp.pageCommand.bind(cdp);
    cdp.pageCommand = async <T = unknown>(
      targetId: string,
      method: string,
      params: any = {},
    ): Promise<T> => {
      if (method === "DOM.getDocument") {
        calls.push({ method, params });
        return { root: { nodeId: 1 } } as T;
      }
      if (method === "DOM.querySelectorAll") {
        calls.push({ method, params });
        return { nodeIds: [10, 11] } as T;
      }
      if (method === "DOM.describeNode") {
        calls.push({ method, params });
        return { node: { backendNodeId: params.nodeId === 10 ? 111 : 222 } } as T;
      }
      return originalPageCommand<T>(targetId, method, params);
    };
  }

  it("reports the match count and defaults to the first match when --nth is omitted (#182)", async () => {
    const calls: Array<{ method: string; params: any }> = [];
    const cdp = createMockCdp(calls);
    mockTwoFileInputs(cdp, calls);

    const res = await dispatchRequest(cdp, {
      method: "upload",
      tabId: tab.shortId,
      selector: "input[type=file]",
      files: [tempFile1],
    });

    assert.ifError(res.error);
    assert.equal(res.result?.selectorMatches, 2);
    assert.equal(res.result?.selectorIndex, 0);
    const uploadCall = calls.find((c) => c.method === "DOM.setFileInputFiles");
    assert.equal(uploadCall?.params.backendNodeId, 111);
  });

  it("uploads to the nth selector match when --nth is provided (#182)", async () => {
    const calls: Array<{ method: string; params: any }> = [];
    const cdp = createMockCdp(calls);
    mockTwoFileInputs(cdp, calls);

    const res = await dispatchRequest(cdp, {
      method: "upload",
      tabId: tab.shortId,
      selector: "input[type=file]",
      nth: 1,
      files: [tempFile1],
    });

    assert.ifError(res.error);
    assert.equal(res.result?.selectorMatches, 2);
    assert.equal(res.result?.selectorIndex, 1);
    const uploadCall = calls.find((c) => c.method === "DOM.setFileInputFiles");
    assert.equal(uploadCall?.params.backendNodeId, 222);
  });

  it("fails with the valid range when --nth is out of range (#182)", async () => {
    const calls: Array<{ method: string; params: any }> = [];
    const cdp = createMockCdp(calls);
    mockTwoFileInputs(cdp, calls);

    const res = await dispatchRequest(cdp, {
      method: "upload",
      tabId: tab.shortId,
      selector: "input[type=file]",
      nth: 2,
      files: [tempFile1],
    });

    assert.ok(res.error);
    assert.match(res.error!.message, /--nth 2 is out of range/);
    assert.match(res.error!.message, /matched 2 element\(s\)/);
    assert.match(res.error!.message, /valid: 0-1/);
    assert.equal(
      calls.some((c) => c.method === "DOM.setFileInputFiles"),
      false,
      "no upload may happen for an out-of-range nth",
    );
  });

  it("rejects invalid nth values before resolving the selector (#182)", async () => {
    for (const nth of [-1, 1.5, Number.NaN, "1" as unknown as number]) {
      const calls: Array<{ method: string; params: any }> = [];
      const cdp = createMockCdp(calls);
      const res = await dispatchRequest(cdp, {
        method: "upload",
        tabId: tab.shortId,
        selector: "input[type=file]",
        nth,
        files: [tempFile1],
      });
      assert.ok(res.error, `nth=${String(nth)} should fail`);
      assert.match(res.error!.message, /--nth must be a non-negative integer/);
      assert.equal(
        calls.some((c) => c.method === "DOM.setFileInputFiles"),
        false,
        `nth=${String(nth)} must not upload`,
      );
    }
  });

  it("rejects --nth with a snapshot ref target (#182)", async () => {
    const calls: Array<{ method: string; params: any }> = [];
    const cdp = createMockCdp(calls);
    tab.refs["3"] = {
      backendDOMNodeId: 777,
      role: "button",
      name: "Upload",
      tagName: "input",
    } as RefInfo;

    const res = await dispatchRequest(cdp, {
      method: "upload",
      tabId: tab.shortId,
      ref: "@3",
      nth: 1,
      files: [tempFile1],
    });

    assert.ok(res.error);
    assert.match(res.error!.message, /--nth can only be used with a CSS selector/);
    assert.equal(
      calls.some((c) => c.method === "DOM.setFileInputFiles"),
      false,
    );
  });
});
