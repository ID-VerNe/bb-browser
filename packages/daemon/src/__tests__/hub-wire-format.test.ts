/**
 * #57 — `hub-bridge.ts` used to reach into `node_modules` for a schema the hub
 * client does not re-export:
 *
 *   import { GetClipWebResultSchema, type GetClipWebCommand } from
 *     "../../../node_modules/@pinixai/hub-client/src/gen/hub_pb.ts";
 *
 * That is only correct while (a) the bundler agrees to transpile `.ts` files
 * living under `node_modules`, (b) pnpm's layout happens to put the package
 * exactly three directories up, and (c) the package keeps shipping `src/`.
 * Both alternatives are closed too: `@pinixai/hub-client@0.2.0` exports nothing
 * from `src/gen/hub_pb` (`exports` lists only "."), and there is no published
 * build with `dist` yet.
 *
 * The command type and the result message are both reachable through exports
 * that *do* exist — ProviderMessage's payload oneof carries the command type,
 * and `create()` builds the nested result from that same descriptor. This file
 * pins the consequences of that swap, because it is a wire-format change even
 * though it should be byte-for-byte identical.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { ProviderMessageSchema, type ProviderMessage } from "@pinixai/hub-client";
import { HubBridge } from "../hub-bridge.js";
import type { CdpConnection } from "../cdp-connection.js";

const HUB_BRIDGE_SOURCE = fileURLToPath(new URL("../hub-bridge.ts", import.meta.url));
// The one file these tests fetch. Comparing against the file on disk (rather
// than against the body that arrived) is what makes a truncated reply fail:
// a handler that sends 20 bytes and calls it the total would otherwise agree
// with itself.
const VIEW_HTML = readFileSync(new URL("../../../../web/view.html", import.meta.url));

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

describe("GetClipWebResult without the deep node_modules import (#57)", () => {
  // Both strings were produced by the previous implementation, i.e. by
  // `create(GetClipWebResultSchema, {...})` with the schema imported straight
  // out of `node_modules`. They are the contract this refactor must preserve.
  const GOLDEN_CONTENT =
    "3a2d0a057265712d3112030102031a18746578742f68746d6c3b20636861727365743d7574662d3822032233222803";
  const GOLDEN_ERROR = "3a1a0a057265712d323a110a096e6f745f666f756e6412046e6f7065";

  it("content response encodes to the same bytes as the schema-based version", () => {
    const message = create(ProviderMessageSchema, {
      payload: {
        case: "getClipWebResult",
        value: {
          requestId: "req-1",
          content: new Uint8Array([1, 2, 3]),
          contentType: "text/html; charset=utf-8",
          etag: '"3"',
          totalSize: 3n,
        },
      },
    });

    assert.equal(hex(toBinary(ProviderMessageSchema, message)), GOLDEN_CONTENT);
  });

  it("error response encodes to the same bytes and nests the HubError", () => {
    const message = create(ProviderMessageSchema, {
      payload: {
        case: "getClipWebResult",
        value: { requestId: "req-2", error: { code: "not_found", message: "nope" } },
      },
    });

    assert.equal(hex(toBinary(ProviderMessageSchema, message)), GOLDEN_ERROR);
  });

  it("decodes back into the pinix.v2 message, not an anonymous object", () => {
    const decoded = fromBinary(ProviderMessageSchema, Buffer.from(GOLDEN_CONTENT, "hex"));
    assert.equal(decoded.payload.case, "getClipWebResult");
    const result = decoded.payload.value;

    // The $typeName is what proves create() used the real descriptor for this
    // nested message instead of leaving a plain object behind.
    assert.equal((result as unknown as { $typeName: string }).$typeName, "pinix.v2.GetClipWebResult");
    assert.equal(result.requestId, "req-1");
    assert.equal(result.contentType, "text/html; charset=utf-8");
    assert.equal(result.etag, '"3"');
    assert.equal(result.totalSize, 3n);
    assert.deepEqual(Array.from(result.content ?? []), [1, 2, 3]);
  });

  it("keeps hub-bridge.ts free of node_modules paths and .ts import specifiers", () => {
    const source = readFileSync(HUB_BRIDGE_SOURCE, "utf8");

    assert.equal(
      source.includes("node_modules"),
      false,
      "hub-bridge.ts must not reference node_modules: module layout is not ours to assume",
    );
    assert.doesNotMatch(
      source,
      /from\s+["'][^"']*\.ts["']/,
      "import specifiers must not end in .ts: they only resolve with a .ts-transpiling loader",
    );
    assert.doesNotMatch(
      source,
      /from\s+["']\.\.\/\.\.\/\.\.\//,
      "hub-bridge.ts must not climb out of the package with relative imports",
    );
    assert.equal(
      source.includes("GetClipWebResultSchema"),
      false,
      "the result is built from ProviderMessageSchema's own descriptor now; re-adding the symbol means the deep import is back",
    );
  });

  it("exposes HubBridge through its own module graph", () => {
    assert.equal(typeof HubBridge, "function");
  });
});

/**
 * The golden strings above prove the API is equivalent, but they build their own
 * message: mutating `handleGetClipWeb` itself (dropping `content`, flipping
 * `notModified`, forgetting `error`) would leave them green. So drive the real
 * handler and read what it puts on the wire.
 */
describe("handleGetClipWeb puts the file on the wire (#57)", () => {
  type GetClipWebCommandInput = {
    requestId?: string;
    path?: string;
    ifNoneMatch?: string;
    offset?: bigint;
    length?: bigint;
  };

  // `handleGetClipWeb` is private and only calls `queue.push`. TypeScript's
  // private is compile-time only, so a narrow cast is enough — no fake messages,
  // no stub of AsyncMessageQueue.
  function drive(cmd: GetClipWebCommandInput): Promise<ProviderMessage["payload"]> {
    const bridge = new HubBridge({
      hubUrl: "https://127.0.0.1:1/none",
      cdp: undefined as unknown as CdpConnection,
    });
    const internals = bridge as unknown as {
      handleGetClipWeb(
        queue: { push(message: ProviderMessage): void },
        cmd: GetClipWebCommandInput,
      ): Promise<void>;
    };

    const sent: ProviderMessage[] = [];
    return internals
      .handleGetClipWeb({ push: (message) => { sent.push(message); } }, cmd)
      .then(() => {
        assert.equal(sent.length, 1, "exactly one reply per request");
        return sent[0].payload;
      });
  }

  async function fetchWhole(): Promise<{ content: Uint8Array; etag: string; totalSize: bigint }> {
    const payload = await drive({ requestId: "r1", path: "view.html" });
    assert.equal(payload.case, "getClipWebResult");
    const value = payload.value;
    assert.equal(value.error, undefined, "a reachable file must not produce an error message");
    assert.equal(value.contentType, "text/html; charset=utf-8");
    assert.ok(value.content && value.content.length > 0, "the file body must be on the wire");
    // Pinned to the real file, not to what we just received.
    assert.equal(value.content.length, VIEW_HTML.length, "the whole file, not a prefix of it");
    assert.equal(value.totalSize, BigInt(VIEW_HTML.length));
    return { content: value.content, etag: value.etag ?? "", totalSize: value.totalSize ?? 0n };
  }

  it("returns the whole file with its content type and size", async () => {
    const { content, etag } = await fetchWhole();
    const text = Buffer.from(content).toString("utf8");
    assert.match(text, /^<!DOCTYPE html>/i, "view.html is served, not some other file");
    assert.match(etag, /^"[0-9a-f]+"$/, "etag is derived from the byte length");
  });

  it("honours offset and length instead of sending the whole file", async () => {
    const whole = await fetchWhole();
    const payload = await drive({
      requestId: "r2",
      path: "view.html",
      offset: 5n,
      length: 5n,
    });
    assert.equal(payload.case, "getClipWebResult");
    const value = payload.value;

    assert.equal(value.content?.length, 5);
    assert.deepEqual(Array.from(value.content ?? []), Array.from(whole.content.slice(5, 10)));
    // totalSize stays the size of the file, not of the slice: the client seeks
    // by offset, so reporting the chunk length would truncate the download.
    assert.equal(value.totalSize, BigInt(whole.content.length));
  });

  it("answers a matching If-None-Match with notModified and no body", async () => {
    const { etag, totalSize } = await fetchWhole();
    const payload = await drive({ requestId: "r3", path: "view.html", ifNoneMatch: etag });
    assert.equal(payload.case, "getClipWebResult");
    const value = payload.value;

    assert.equal(value.notModified, true);
    // A bytes field defaults to an empty Uint8Array, not undefined — what matters
    // is that no body was copied in.
    assert.equal(value.content?.length ?? 0, 0, "304 must not carry a body");
    assert.ok(!value.contentType, "304 must not claim a content type");
    assert.equal(value.etag, etag);
    assert.equal(value.totalSize, totalSize);
  });

  it("turns a path escape into an invalid_argument HubError", async () => {
    const payload = await drive({ requestId: "r4", path: "../package.json" });
    assert.equal(payload.case, "getClipWebResult");
    const value = payload.value;

    assert.equal(value.content?.length ?? 0, 0);
    assert.ok(value.error, "an unservable path must report an error, not an empty file");
    assert.equal(value.error.code, "invalid_argument");
    assert.equal(value.error.message, "Invalid path");
  });
});
