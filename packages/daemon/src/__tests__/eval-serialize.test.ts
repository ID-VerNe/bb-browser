/**
 * #160 — `eval` RemoteObject serialization.
 *
 * Runtime.evaluate results that cannot be represented in JSON must be mapped
 * to a documented JSON-safe envelope instead of leaking the raw CDP
 * RemoteObject description to the CLI output.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { serializeRemoteObject } from "../eval-serialize.js";

describe("serializeRemoteObject (#160)", () => {
  it("passes plain JSON values through unchanged", () => {
    assert.equal(serializeRemoteObject({ value: "hello" }), "hello");
    assert.equal(serializeRemoteObject({ value: 42 }), 42);
    assert.equal(serializeRemoteObject({ value: true }), true);
    assert.equal(serializeRemoteObject({ value: null }), null);
    assert.deepEqual(serializeRemoteObject({ value: { a: [1, "x"] } }), { a: [1, "x"] });
  });

  it("maps undefined", () => {
    assert.deepEqual(
      serializeRemoteObject({ type: "undefined", description: "undefined" }),
      { type: "undefined", description: "undefined" },
    );
  });

  it("maps bigint", () => {
    assert.deepEqual(
      serializeRemoteObject({ type: "bigint", unserializableValue: "10n", description: "10n" }),
      { type: "bigint", description: "10n", unserializableValue: "10n" },
    );
  });

  it("maps non-finite number values", () => {
    const cases: Array<[raw: string, kind: string]> = [
      ["NaN", "nan"],
      ["Infinity", "infinity"],
      ["-Infinity", "negative_infinity"],
      ["-0", "negative_zero"],
    ];
    for (const [raw, kind] of cases) {
      assert.deepEqual(
        serializeRemoteObject({ type: "number", unserializableValue: raw, description: raw }),
        { type: kind, description: raw, unserializableValue: raw },
      );
    }
  });

  it("maps function and symbol", () => {
    assert.deepEqual(
      serializeRemoteObject({ type: "function", description: "function foo() {}" }),
      { type: "function", description: "function foo() {}" },
    );
    assert.deepEqual(
      serializeRemoteObject({ type: "symbol", description: "Symbol(s)" }),
      { type: "symbol", description: "Symbol(s)" },
    );
  });

  it("maps object subtypes: date, regexp, map, set, reference", () => {
    assert.deepEqual(
      serializeRemoteObject({ type: "object", subtype: "date", description: "Mon Dec 19 2026" }),
      { type: "date", description: "Mon Dec 19 2026" },
    );
    assert.deepEqual(
      serializeRemoteObject({ type: "object", subtype: "regexp", description: "/re/" }),
      { type: "regexp", description: "/re/" },
    );
    assert.deepEqual(
      serializeRemoteObject({ type: "object", subtype: "map", description: "Map(2) {}" }),
      { type: "map", description: "Map(2) {}" },
    );
    assert.deepEqual(
      serializeRemoteObject({ type: "object", subtype: "set", description: "Set(1) {}" }),
      { type: "set", description: "Set(1) {}" },
    );
    assert.deepEqual(
      serializeRemoteObject({ type: "object", description: "{}" }),
      { type: "reference", description: "{}" },
    );
  });

  it("returns undefined for a missing result", () => {
    assert.equal(serializeRemoteObject(undefined), undefined);
  });
});
