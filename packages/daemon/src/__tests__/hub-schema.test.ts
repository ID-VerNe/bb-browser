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
 * is consumed by this schema builder alone — it says nothing about how the
 * CLI behaves (that has its own hard-coded command set in index.ts).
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
      const wireParams = Object.entries(cmd.params)
        .filter(([, def]) => def.cliOnly !== true)
        .map(([name]) => name);
      assert.deepEqual(
        Object.keys(schemaOf(cmd.method).properties).sort(),
        wireParams.sort(),
        `${cmd.method} publishes a different wire parameter set than it declares`,
      );
    }

    for (const method of ["open", "snap", "click"]) {
      const cmd = getCommand(method);
      assert.ok(cmd, `unknown command: ${method}`);
      for (const name of ["waitFor", "waitNetworkIdle", "timeoutMs"]) {
        assert.equal(cmd.params[name]?.cliOnly, true, `${method}.${name} must be CLI-only`);
        assert.equal(
          schemaOf(method).properties[name],
          undefined,
          `${method}.${name} must not be published to Hub`,
        );
      }
    }
  });

  it("does not require tab on commands that act on the current tab", () => {
    // `bb-browser reload` (no --tab) is a normal local call and a legal remote
    // invoke: the daemon falls back to the current tab and serves it. Publishing
    // required:["tab"] would advertise a requirement that does not exist and
    // would start rejecting such calls if the Hub ever validates schemas. The
    // declaration keeps tab.required: true; that flag only feeds this builder.
    for (const method of ["back", "forward", "reload", "close", "screenshot", "frame_main"]) {
      const schema = schemaOf(method);
      assert.ok(schema.properties.tab, `${method} should publish tab`);
      assert.ok(!schema.required?.includes("tab"), `${method} must not require tab`);
    }
  });

  it("requires tab on tab_select, where the tab is the operand", () => {
    // The daemon already fails without a tab ("Missing tab parameter",
    // command-dispatch.ts), and the CLI requires a positional one. The schema
    // should say so too, even though hub-bridge does not validate it today.
    const schema = schemaOf("tab_select");
    assert.deepEqual(schema.required, ["tab"]);
    assert.match(schema.properties.tab.description, /tab/i);
  });

  it("keeps business params required and tab optional on mixed commands", () => {
    const fill = schemaOf("fill");
    assert.deepEqual(fill.required, ["text"]);
    assert.ok(fill.properties.ref);
    assert.ok(fill.properties.selector);
    assert.ok(fill.properties.locator);
    assert.ok(fill.properties.nth);
    assert.ok(fill.properties.tab);

    const click = schemaOf("click");
    assert.equal(click.required, undefined);
    assert.ok(click.properties.ref);
    assert.ok(click.properties.selector);
    assert.ok(click.properties.locator);
    assert.ok(click.properties.nth);
    assert.ok(click.properties.tab);
  });

  it("leaves genuinely parameterless commands empty", () => {
    const empty = { type: "object", properties: {}, additionalProperties: true };
    assert.deepEqual(schemaOf("tab_list"), empty);
    assert.deepEqual(schemaOf("site_list"), empty);
  });
});
