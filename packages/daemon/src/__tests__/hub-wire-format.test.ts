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
import { ProviderMessageSchema } from "@pinixai/hub-client";

const HUB_BRIDGE_SOURCE = fileURLToPath(new URL("../hub-bridge.ts", import.meta.url));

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

  it("loads the module graph without a resolver error", async () => {
    const mod = await import("../hub-bridge.js");
    assert.equal(typeof mod.HubBridge, "function");
  });
});
