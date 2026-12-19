/**
 * #160 — `download` / `upload` parameter validation.
 *
 * Malformed parameters (non-string `path`, `files: [null]`, non-string file
 * entries) must produce a structured `fail()` response with a clear message,
 * never a native `path.resolve` TypeError leaking through as the HTTP 400.
 */

import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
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
