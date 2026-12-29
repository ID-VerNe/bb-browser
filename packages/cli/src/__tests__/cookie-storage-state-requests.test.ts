import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseArgs } from "../parse-args.js";
import { buildCommandRequest } from "../request-builders.js";

function requestFor(argv: string[], tabId = "tab-1") {
  const parsed = parseArgs(["node", "bb-browser", ...argv]);
  return buildCommandRequest(parsed, { defaultTabId: tabId });
}

describe("cookie/storage/state CLI request builders", () => {
  it("builds cookie set requests with scope and attributes", () => {
    const req = requestFor([
      "cookies", "set", "session", "secret",
      "--url", "https://example.com/login",
      "--path", "/login",
      "--expires", "1893456000",
      "--same-site", "lax",
      "--secure",
      "--http-only",
    ]);

    assert.equal(req.method, "cookies");
    assert.equal(req.action, "set");
    assert.equal(req.name, "session");
    assert.equal(req.value, "secret");
    assert.equal(req.url, "https://example.com/login");
    assert.equal(req.cookiePath, "/login");
    assert.equal(req.expires, 1893456000);
    assert.equal(req.sameSite, "lax");
    assert.equal(req.secure, true);
    assert.equal(req.httpOnly, true);
    assert.equal(req.tabId, "tab-1");
  });

  it("builds scoped delete and all-origin clear requests", () => {
    const del = requestFor([
      "cookies", "delete", "sid", "--domain", "example.com", "--path", "/app",
    ]);
    assert.equal(del.action, "delete");
    assert.equal(del.name, "sid");
    assert.equal(del.domain, "example.com");
    assert.equal(del.cookiePath, "/app");

    const clear = requestFor(["cookies", "clear", "--all"]);
    assert.equal(clear.action, "clear");
    assert.equal(clear.all, true);
  });

  it("defaults cookie list action and preserves filter", () => {
    const req = requestFor(["cookies", "--filter", "session"]);
    assert.equal(req.method, "cookies");
    assert.equal(req.action, "list");
    assert.equal(req.filter, "session");
  });

  it("builds localStorage and sessionStorage requests", () => {
    const set = requestFor([
      "storage", "set", "token", "abc",
      "--type", "session",
      "--origin", "https://example.com",
    ]);
    assert.equal(set.method, "storage");
    assert.equal(set.action, "set");
    assert.equal(set.name, "token");
    assert.equal(set.value, "abc");
    assert.equal(set.storageType, "session");
    assert.equal(set.origin, "https://example.com");

    const list = requestFor(["storage", "list", "--type", "local"]);
    assert.equal(list.action, "list");
    assert.equal(list.storageType, "local");
  });

  it("rejects unsupported storage types and missing keys", () => {
    assert.throws(
      () => requestFor(["storage", "list", "--type", "indexeddb"]),
      /--type 只支持 local 或 session/,
    );
    assert.throws(
      () => requestFor(["storage", "delete"]),
      /storage delete/,
    );
  });

  it("builds state save/load requests and treats the positional path as managed name", () => {
    const save = requestFor(["state", "save", "backup.json"]);
    assert.equal(save.method, "state");
    assert.equal(save.action, "save");
    assert.equal(save.path, "backup.json");

    const load = requestFor(["state", "load", "backup.json"]);
    assert.equal(load.action, "load");
    assert.equal(load.path, "backup.json");
  });

  it("requires a state snapshot name for load", () => {
    assert.throws(() => requestFor(["state", "load"]), /state load/);
  });
});
