/**
 * `snap` / `snap -i` value display (#201 item 4).
 *
 * Filled inputs/textareas must show their current live value instead of the
 * placeholder (React-controlled fields keep the value on the DOM property),
 * while empty fields still fall back to the placeholder. Credential-bearing
 * fields (password type, secret/token/pat/etc. metadata, data-1p-ignore)
 * only expose a length marker, never the raw value, in both the snapshot
 * text and `refs` / JSON output.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { convertBuildDomTreeResult } from "../command-dispatch.js";

interface TestNode {
  tagName: string;
  xpath?: string | null;
  attributes?: Record<string, string>;
  liveValue?: string;
  children?: string[];
  highlightIndex?: number;
}

function element(overrides: TestNode): TestNode {
  return { xpath: null, attributes: {}, children: [], highlightIndex: 0, ...overrides };
}

function snap(node: TestNode, interactiveOnly = true) {
  return convertBuildDomTreeResult(
    { rootId: "root", rootIds: ["root"], map: { root: node } } as never,
    { interactiveOnly, compact: false },
  );
}

function assertDoesNotInclude(haystack: string, needle: string, message?: string) {
  assert.ok(!haystack.includes(needle), message ?? `expected output not to contain ${JSON.stringify(needle)}`);
}

const SECRET_93 = "a".repeat(93);

describe("snap input values", () => {
  it("shows a filled live value instead of the placeholder", () => {
    const result = snap(
      element({
        tagName: "input",
        attributes: { name: "fullName", placeholder: "Full name", value: "default" },
        liveValue: "Alice Wang",
      }),
    );

    assert.match(result.snapshot, /"Alice Wang"/);
    assert.doesNotMatch(result.snapshot, /Full name/);
    assert.equal(result.refs["0"]?.name, "Alice Wang");
  });

  it("falls back to the placeholder when the field is empty", () => {
    const result = snap(
      element({
        tagName: "input",
        attributes: { placeholder: "Full name" },
        liveValue: "",
      }),
    );

    assert.match(result.snapshot, /"Full name"/);
    assert.equal(result.refs["0"]?.name, "Full name");
  });

  it("uses the value attribute when no live property was captured", () => {
    const result = snap(
      element({
        tagName: "input",
        attributes: { name: "username", value: "bob" },
      }),
    );

    assert.match(result.snapshot, /"bob"/);
  });

  it("treats a captured empty live value as empty even with a stale default attribute", () => {
    const result = snap(
      element({
        tagName: "input",
        attributes: { placeholder: "Full name", value: "initial-default" },
        liveValue: "",
      }),
    );

    assert.match(result.snapshot, /"Full name"/);
    assert.doesNotMatch(result.snapshot, /initial-default/);
  });

  it("reads React-controlled values from the live property even when the attribute is stale", () => {
    // React updates el.value without updating the value attribute; the
    // placeholder stays in the attribute while the typed value lives on
    // the property.
    const result = snap(
      element({
        tagName: "input",
        attributes: { placeholder: "Full name" },
        liveValue: "React Controlled Value",
      }),
    );

    assert.match(result.snapshot, /"React Controlled Value"/);
    assert.doesNotMatch(result.snapshot, /Full name/);
  });

  it("shows the live value for a filled textarea", () => {
    const result = snap(
      element({
        tagName: "textarea",
        attributes: { name: "bio", placeholder: "Tell us about you" },
        liveValue: "textarea current body",
      }),
    );

    assert.match(result.snapshot, /"textarea current body"/);
    assert.doesNotMatch(result.snapshot, /Tell us about you/);
  });

  it("keeps an explicit aria-label ahead of the value", () => {
    const result = snap(
      element({
        tagName: "input",
        attributes: { "aria-label": "Email", placeholder: "e@example.com" },
        liveValue: "alice@example.com",
      }),
    );

    assert.match(result.snapshot, /"Email"/);
    assert.doesNotMatch(result.snapshot, /alice@example\.com/);
    assert.equal(result.refs["0"]?.name, "Email");
  });
});

describe("sensitive field redaction", () => {
  const cases: Array<{ label: string; attributes: Record<string, string> }> = [
    { label: "type=password", attributes: { type: "password", name: "secret" } },
    { label: "name contains secret", attributes: { name: "secret_value" } },
    { label: "id contains token", attributes: { id: "access-token" } },
    { label: "aria-label contains pat", attributes: { "aria-label": "Personal Access Token" } },
    { label: "placeholder contains secret", attributes: { placeholder: "YOUR_SECRET_NAME" } },
    { label: "placeholder is token", attributes: { placeholder: "token" } },
    { label: "autocomplete current-password", attributes: { autocomplete: "current-password" } },
    { label: "data-1p-ignore", attributes: { "data-1p-ignore": "" } },
    { label: "Chinese password label", attributes: { "aria-label": "登录密码" } },
  ];

  for (const { label, attributes } of cases) {
    it(`masks the live value for ${label}`, () => {
      const result = snap(
        element({ tagName: "input", attributes, liveValue: SECRET_93 }),
      );

      assert.ok(
        result.snapshot.includes("（93 chars）"),
        `expected length marker in snapshot: ${result.snapshot}`,
      );
      assert.ok(result.snapshot.includes("••••••••"));
      assertDoesNotInclude(result.snapshot, SECRET_93);
      assertDoesNotInclude(JSON.stringify(result.refs), SECRET_93);
      assertDoesNotInclude(JSON.stringify(result), SECRET_93);
      assert.ok(result.refs["0"]?.name?.includes("••••••••（93 chars）"));
    });
  }

  it("appends a masked length marker to an aria-labeled sensitive field", () => {
    const result = snap(
      element({
        tagName: "input",
        attributes: { "aria-label": "Personal Access Token" },
        liveValue: SECRET_93,
      }),
    );

    assert.equal(
      result.refs["0"]?.name,
      "Personal Access Token ••••••••（93 chars）",
    );
    assert.match(result.snapshot, /Personal Access Token/);
    assert.ok(result.snapshot.includes("（93 chars）"));
    assertDoesNotInclude(result.snapshot, SECRET_93);
  });

  it("masks a password value coming from the value attribute (no live field)", () => {
    const result = snap(
      element({
        tagName: "input",
        attributes: { type: "password", value: "abc123secret" },
      }),
    );

    assert.ok(result.snapshot.includes("（12 chars）"));
    assertDoesNotInclude(result.snapshot, "abc123secret");
    assertDoesNotInclude(JSON.stringify(result), "abc123secret");
  });

  it("shows the placeholder (not an empty mask) when a sensitive field is empty", () => {
    const result = snap(
      element({
        tagName: "input",
        attributes: { type: "password", placeholder: "secret_value" },
        liveValue: "",
      }),
    );

    assert.match(result.snapshot, /"secret_value"/);
    assert.doesNotMatch(result.snapshot, /chars）/);
  });

  it("masks sensitive values in the full (non-interactive) snapshot tree too", () => {
    const result = snap(
      element({
        tagName: "input",
        attributes: { type: "password", name: "secret" },
        liveValue: SECRET_93,
      }),
      false,
    );

    assert.ok(result.snapshot.includes("（93 chars）"));
    assertDoesNotInclude(result.snapshot, SECRET_93);
    assertDoesNotInclude(JSON.stringify(result), SECRET_93);
  });
});
