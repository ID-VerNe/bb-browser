/**
 * Published command schemas — what a Hub/Clip caller sees for each command.
 *
 * `commandToJsonSchema` used to skip `tab` unconditionally ("Hub handles tab
 * routing separately"), which emptied the schema of the seven commands whose
 * only parameter is a tab: `back`, `forward`, `reload`, `close`, `screenshot`,
 * `tab_select`, `frame_main`. `tab_select` was the worst of them — it takes
 * nothing but a tab, so the published schema claimed "no arguments" about the
 * one argument the command exists for.
 *
 * The fix publishes `tab` as a property while keeping it out of `required` for
 * routing commands, because absence is legal on the wire: `ensurePageTarget()`
 * falls back to the current target, then to the first page. `ParamDef.required`
 * is the CLI's contract (via `requiresTab`), not the wire contract.
 *
 * Runs against the built package on purpose: the schema the Hub registers is
 * the built artifact, so a stale `dist` should fail here rather than ship.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { COMMANDS, commandToJsonSchema, getCommand } from "@bb-browser/shared";

interface PublishedSchema {
  type: string;
  properties: Record<string, { type: string; description: string }>;
  required?: string[];
  additionalProperties: boolean;
}

function schemaOf(method: string): PublishedSchema {
  const cmd = getCommand(method);
  assert.ok(cmd, `unknown command: ${method}`);
  return JSON.parse(commandToJsonSchema(cmd)) as PublishedSchema;
}

describe("published command schemas", () => {
  it("publishes every declared parameter, including tab", () => {
    // The shape of the original bug: a `continue` in the builder swallowed one
    // parameter, so the registry disagreed with the command definition. Assert
    // over the whole set rather than over a few interesting commands.
    for (const cmd of COMMANDS) {
      assert.deepEqual(
        Object.keys(schemaOf(cmd.method).properties).sort(),
        Object.keys(cmd.params).sort(),
        `${cmd.method} publishes a different parameter set than it declares`,
      );
    }
  });

  it("does not require tab on commands that act on the current tab", () => {
    // `bb-browser reload` (no --tab) is a normal local call and a legal remote
    // invoke; publishing required:["tab"] would reject it at the Hub while the
    // daemon happily serves it. tab.required stays true in the declaration —
    // that is the CLI's contract, enforced through requiresTab.
    for (const method of ["back", "forward", "reload", "close", "screenshot", "frame_main"]) {
      const schema = schemaOf(method);
      assert.ok(schema.properties.tab, `${method} should publish tab`);
      assert.ok(!schema.required?.includes("tab"), `${method} must not require tab`);
    }
  });

  it("requires tab on tab_select, where the tab is the operand", () => {
    // Without a tab it resolves to the current tab and re-selects it: a
    // successful no-op. A schema error is the honest answer.
    const schema = schemaOf("tab_select");
    assert.deepEqual(schema.required, ["tab"]);
    assert.match(schema.properties.tab.description, /tab/i);
  });

  it("keeps business params required and tab optional on mixed commands", () => {
    const click = schemaOf("click");
    assert.deepEqual(click.required, ["ref"]);
    assert.ok(click.properties.tab);
  });

  it("leaves genuinely parameterless commands empty", () => {
    const empty = { type: "object", properties: {}, additionalProperties: true };
    assert.deepEqual(schemaOf("tab_list"), empty);
    assert.deepEqual(schemaOf("site_list"), empty);
  });
});
