/**
 * Unit tests for the #298 unified locator parser / helpers.
 * CDP frame evaluation is covered by command-dispatch integration tests.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  assertNthAllowed,
  hasExplicitLocatorPrefix,
  isSnapshotRefToken,
  locatorCacheKey,
  parseLocatorInput,
} from "../locator-resolver.js";

describe("parseLocatorInput", () => {
  it("treats bare non-numeric tokens as CSS (legacy selector behaviour)", () => {
    assert.deepEqual(parseLocatorInput(".submit-btn"), {
      kind: "css",
      value: ".submit-btn",
      exact: false,
      name: undefined,
      raw: ".submit-btn",
    });
    assert.equal(parseLocatorInput("#login-form input").kind, "css");
  });

  it("strips surrounding quotes from bare CSS", () => {
    const p = parseLocatorInput('"#submit"');
    assert.equal(p.kind, "css");
    assert.equal(p.value, "#submit");
  });

  it("parses snapshot refs with or without @", () => {
    assert.deepEqual(parseLocatorInput("@12"), {
      kind: "ref",
      value: "12",
      exact: false,
      name: undefined,
      raw: "@12",
    });
    assert.equal(parseLocatorInput("12").kind, "ref");
    assert.equal(parseLocatorInput("12").value, "12");
  });

  it("parses explicit prefixes", () => {
    assert.equal(parseLocatorInput("css=.btn").kind, "css");
    assert.equal(parseLocatorInput("css=.btn").value, ".btn");

    const text = parseLocatorInput("text=Submit");
    assert.equal(text.kind, "text");
    assert.equal(text.value, "Submit");
    assert.equal(text.exact, false);

    const role = parseLocatorInput("role=button");
    assert.equal(role.kind, "role");
    assert.equal(role.value, "button");

    assert.equal(parseLocatorInput("label=Email").kind, "label");
    assert.equal(parseLocatorInput("testid=login").kind, "testid");
  });

  it("treats quoted text values as exact match", () => {
    const p = parseLocatorInput('text="Submit"');
    assert.equal(p.kind, "text");
    assert.equal(p.value, "Submit");
    assert.equal(p.exact, true);
  });

  it("respects --exact for unquoted text", () => {
    const p = parseLocatorInput("text=Submit", { exact: true });
    assert.equal(p.exact, true);
  });

  it("extracts an accessible-name suffix from role=...[name=\"...\"]", () => {
    const p = parseLocatorInput('role=button[name="Submit"]');
    assert.equal(p.kind, "role");
    assert.equal(p.value, "button");
    assert.equal(p.name, "Submit");

    const single = parseLocatorInput("role=link[name='Docs']");
    assert.equal(single.value, "link");
    assert.equal(single.name, "Docs");

    const bare = parseLocatorInput("role=button");
    assert.equal(bare.name, undefined);
  });

  it("uses --name for role locators without a suffix", () => {
    const p = parseLocatorInput("role=button", { name: "Submit" });
    assert.equal(p.name, "Submit");
  });

  it("parses ref= prefix and strips leading @", () => {
    assert.equal(parseLocatorInput("ref=7").value, "7");
    assert.equal(parseLocatorInput("ref=@7").value, "7");
  });

  it("rejects unknown prefixes", () => {
    assert.throws(
      () => parseLocatorInput("xpath=//button"),
      /Unknown locator prefix "xpath="\. Supported/,
    );
  });

  it("rejects empty input", () => {
    assert.throws(() => parseLocatorInput("   "), /Empty locator/);
  });

  it("rejects a non-numeric ref value", () => {
    assert.throws(() => parseLocatorInput("ref=abc"), /Invalid snapshot ref/);
  });

  it("rejects an empty prefixed value", () => {
    assert.throws(() => parseLocatorInput("css="), /Empty css locator value/);
  });
});

describe("assertNthAllowed", () => {
  it("allows --nth for CSS/text/role/label/testid", () => {
    for (const kind of ["css", "text", "role", "label", "testid"] as const) {
      assert.doesNotThrow(() =>
        assertNthAllowed(2, {
          kind,
          value: "x",
          exact: false,
          raw: `${kind}=x`,
        }),
      );
    }
  });

  it("rejects --nth combined with a snapshot ref", () => {
    assert.throws(
      () =>
        assertNthAllowed(1, {
          kind: "ref",
          value: "3",
          exact: false,
          raw: "@3",
        }),
      /--nth cannot be combined with a snapshot ref/,
    );
  });

  it("allows omitted nth", () => {
    assert.doesNotThrow(() =>
      assertNthAllowed(undefined, {
        kind: "ref",
        value: "3",
        exact: false,
        raw: "@3",
      }),
    );
  });
});

describe("token classifiers", () => {
  it("isSnapshotRefToken", () => {
    assert.equal(isSnapshotRefToken("@12"), true);
    assert.equal(isSnapshotRefToken("12"), true);
    assert.equal(isSnapshotRefToken(" 3 "), true);
    assert.equal(isSnapshotRefToken(".btn"), false);
    assert.equal(isSnapshotRefToken("text=x"), false);
  });

  it("hasExplicitLocatorPrefix", () => {
    assert.equal(hasExplicitLocatorPrefix("css=.x"), true);
    assert.equal(hasExplicitLocatorPrefix(" text=Submit "), true);
    assert.equal(hasExplicitLocatorPrefix("role=button"), true);
    assert.equal(hasExplicitLocatorPrefix(".btn"), false);
    assert.equal(hasExplicitLocatorPrefix("12"), false);
    assert.equal(hasExplicitLocatorPrefix(undefined), false);
  });

  it("builds stable cache keys", () => {
    const css = parseLocatorInput("css=.btn");
    assert.equal(locatorCacheKey(css, 0), "loc:css:.btn");
    assert.equal(locatorCacheKey(css, 2), "loc:css:.btn#2");

    const text = parseLocatorInput("text=Submit");
    assert.equal(locatorCacheKey(text, 0), "loc:text:Submit");
  });
});
