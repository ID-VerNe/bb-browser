/**
 * #296: command registry consistency tests.
 *
 * The registry is the single source for per-command help, `--tab`
 * enforcement, `--jq` scope, raw-argv passthrough, and the global parser
 * flag table. These tests lock the equivalence of the refactor against the
 * pre-registry hardcoded sets in `index.ts` / `cli-errors.ts` /
 * `site-args.ts` / `parse-args.ts`.
 *
 * They intentionally do NOT assert strict rejection of unknown long flags:
 * current main keeps unknown tokens as positional args (#158, see
 * parse-args.test.ts). `classifyUnknownLongFlag` only classifies; enabling
 * enforcement is a separate follow-up decision.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  COMMAND_REGISTRY,
  COMMAND_NAMES,
  CLI_COMMAND_HELP_KEYS,
  FLAG_SPECS,
  VALUE_FLAGS,
  BOOLEAN_FLAGS,
  SITE_VALUE_FLAGS,
  SITE_BOOLEAN_FLAGS,
  SITE_SHORT_VALUE_FLAGS,
  SITE_SHORT_BOOLEAN_FLAGS,
  getCommandDefinition,
  isKnownCommand,
  isTabRequired,
  isSubcommandTabRequired,
  isTabOrDomainCommand,
  isJqSupportedCommand,
  getPassthroughMode,
  classifyUnknownLongFlag,
  parseNonNegativeIndex,
} from "../command-registry.js";
import { getCommandHelp } from "../command-help.js";
import { CLI_VALUE_FLAGS } from "../site-args.js";
import { parseArgs } from "../parse-args.js";

/** Commands that required `--tab` in the pre-registry `TAB_REQUIRED_COMMANDS`. */
const EXPECTED_TAB_REQUIRED = [
  "snap", "screenshot", "pdf", "get", "find", "download", "clipboard",
  "click", "dblclick", "drag", "mouse", "hover", "fill", "type",
  "check", "uncheck", "select", "upload",
  "press", "scroll", "resize", "emulate", "back", "forward", "reload", "close",
  "frame", "dialog", "network", "console", "errors",
  "goto", "cookies", "storage", "state", "source",
] as const;

/** `eval` is the only `--tab | --domain` command. */
const EXPECTED_TAB_OR_DOMAIN = ["eval"] as const;

/** Commands accepting/forwarding `--tab` without a global requirement. */
const EXPECTED_TAB_OPTIONAL = [
  "open", "batch", "read", "tab", "auth", "trace", "record", "site",
] as const;

/** All 56 user-facing CLI commands (matches command-help.test.ts). */
const EXPECTED_COMMAND_NAMES = [
  "open", "batch", "goto", "snap", "click", "dblclick", "drag", "mouse",
  "hover", "fill", "type", "get", "read", "find",
  "screenshot", "pdf", "press", "scroll", "resize", "emulate", "back", "forward",
  "reload", "close",
  "check", "uncheck", "select", "upload", "download", "clipboard", "eval",
  "wait",
  "daemon", "tab", "session", "auth", "status", "frame", "dialog", "network",
  "console", "errors", "cookies", "storage", "state", "source", "trace", "record", "site",
  "config", "mcp", "skills", "doctor", "profiles", "guide", "star",
] as const;

describe("command registry coverage", () => {
  it("registers every user-facing CLI command with help metadata", () => {
    assert.deepEqual([...COMMAND_NAMES].sort(), [...EXPECTED_COMMAND_NAMES].sort());
    assert.equal(COMMAND_NAMES.length, 56);

    for (const name of COMMAND_NAMES) {
      const entry = COMMAND_REGISTRY[name];
      assert.ok(entry, `missing entry for ${name}`);
      assert.ok(entry.summary.trim().length > 0, `${name} needs a summary`);
      assert.ok(Array.isArray(entry.usage) && entry.usage.length > 0, `${name} needs usage`);
      for (const line of [...(entry.args ?? []), ...(entry.options ?? [])]) {
        assert.equal(line.length, 2, `${name} help lines must be [flag, desc] tuples`);
        assert.ok(line[0].length > 0 && line[1].length > 0, `${name} has an empty help line`);
      }
    }
  });

  it("marks wait as a CLI-only command with no mandatory tab (#290)", () => {
    const wait = COMMAND_REGISTRY.wait;
    assert.ok(wait, "wait must be registered");
    assert.equal(wait.cliOnly, true);
    // Fixed-millisecond mode needs neither --tab nor a daemon; other modes
    // self-validate --tab at runtime.
    assert.equal(wait.tab, "none");
  });

  it("marks doctor as a CLI-only read-only diagnostic with no mandatory tab (#291)", () => {
    const doctor = COMMAND_REGISTRY.doctor;
    assert.ok(doctor, "doctor must be registered");
    assert.equal(doctor.cliOnly, true);
    assert.equal(doctor.tab, "none");
    assert.equal(doctor.jq, false);
    // --cdp-host/--port are doctor-specific help lines; --json is appended by
    // the renderer's common-options section.
    for (const flag of ["--cdp-host", "--port"]) {
      assert.ok(
        doctor.options?.some(([name]) => name.includes(flag)),
        `doctor help should mention ${flag}`,
      );
    }
    const rendered = getCommandHelp("doctor");
    assert.ok(rendered, "doctor help must render");
    assert.match(rendered!, /--json/);
    assert.match(rendered!, /只读/);
  });

  it("exposes exactly the same help keys as the registry command names", () => {
    assert.deepEqual([...CLI_COMMAND_HELP_KEYS].sort(), [...COMMAND_NAMES].sort());
    for (const name of CLI_COMMAND_HELP_KEYS) {
      assert.ok(getCommandHelp(name), `getCommandHelp(${name}) returned null`);
      assert.match(getCommandHelp(name)!, /用法:/);
    }
  });

  it("resolves the snapshot alias and unknown commands", () => {
    assert.equal(getCommandDefinition("snapshot")?.name, "snap");
    assert.equal(getCommandDefinition("snap")?.name, "snap");
    assert.equal(getCommandDefinition("nope"), undefined);
    assert.equal(getCommandDefinition(null), undefined);
    assert.equal(isKnownCommand("site"), true);
    assert.equal(isKnownCommand("frobnicate"), false);
    assert.equal(isKnownCommand(undefined), false);
  });
});

describe("tab semantics equivalence", () => {
  it("marks exactly the historical required-tab commands (plus #288 mouse and #289 emulation commands)", () => {
    const required = COMMAND_NAMES.filter((n) => COMMAND_REGISTRY[n].tab === "required");
    assert.deepEqual([...required].sort(), [...EXPECTED_TAB_REQUIRED].sort());
    assert.equal(required.length, 36);

    for (const name of EXPECTED_TAB_REQUIRED) {
      assert.equal(isTabRequired(name), true, `${name} should require --tab`);
    }
    for (const name of COMMAND_NAMES) {
      if (!(EXPECTED_TAB_REQUIRED as readonly string[]).includes(name)) {
        assert.equal(isTabRequired(name), false, `${name} must not require --tab`);
      }
    }
    // Same falsy behavior as the old Set.has for null/undefined/unknown.
    assert.equal(isTabRequired(null), false);
    assert.equal(isTabRequired(undefined), false);
    assert.equal(isTabRequired("does-not-exist"), false);
  });

  it("marks eval as tab-or-domain and the rest as optional/none", () => {
    const tabOrDomain = COMMAND_NAMES.filter(
      (n) => COMMAND_REGISTRY[n].tab === "tab-or-domain",
    );
    assert.deepEqual(tabOrDomain, [...EXPECTED_TAB_OR_DOMAIN]);
    assert.equal(isTabOrDomainCommand("eval"), true);
    assert.equal(isTabOrDomainCommand("snap"), false);

    const optional = COMMAND_NAMES.filter((n) => COMMAND_REGISTRY[n].tab === "optional");
    assert.deepEqual([...optional].sort(), [...EXPECTED_TAB_OPTIONAL].sort());

    // Every command has one of the four tab classes (partition).
    for (const name of COMMAND_NAMES) {
      assert.ok(
        ["required", "tab-or-domain", "optional", "none"].includes(COMMAND_REGISTRY[name].tab),
        `${name} has an invalid tab class`,
      );
    }
  });
});

describe("jq scope and raw passthrough", () => {
  it("supports --jq only on site", () => {
    const jqCommands = COMMAND_NAMES.filter((n) => COMMAND_REGISTRY[n].jq);
    assert.deepEqual(jqCommands, ["site"]);
    assert.equal(isJqSupportedCommand("site"), true);
    for (const cmd of ["snap", "click", "fill", "get", "eval", "network", "tab", "status"]) {
      assert.equal(isJqSupportedCommand(cmd), false, `--jq must be rejected on ${cmd}`);
    }
    assert.equal(isJqSupportedCommand(null), false);
    assert.equal(isJqSupportedCommand(undefined), false);
  });

  it("marks site and daemon as raw-argv passthrough commands", () => {
    assert.equal(getPassthroughMode("site"), "site");
    assert.equal(getPassthroughMode("daemon"), "daemon");
    assert.equal(getPassthroughMode("snap"), undefined);
    assert.equal(COMMAND_REGISTRY.site.passthrough, "site");
    assert.equal(COMMAND_REGISTRY.daemon.passthrough, "daemon");
  });
});

describe("global flag table", () => {
  it("declares every parser token with a unique canonical field mapping", () => {
    // 64 value tokens + 44 boolean tokens (historical parse-args tables;
    // #288 added the --button value flag, #287 added --target/--dir/--ref
    // value flags and the --global boolean flag; #289 added
    // --scale/--device/--color-scheme/--reduced-motion/--media value flags
    // and the --mobile/--reset boolean flags; #290 added --state/--text/
    // --load/--fn for the standalone wait command (--url already existed);
    // #294 added screenshot --format/--quality and PDF paper/margin/
    // page-range value flags plus --landscape/--print-background/
    // --header-footer/--prefer-css-page-size boolean flags; #292 added
    // snap --diff (a command-local option, not a global flag); #297 added
    // cookie --path/--expires/--same-site and storage --origin value flags
    // plus --secure/--http-only/--all boolean flags; #298 added the --name
    // value and --exact boolean flags for `find`; #356 added eval --file
    // (the --stdin boolean flag already existed for batch); read added --llms
    // value flag and --outline/--raw/--require-md boolean flags; MCP HTTP
    // parity added --http-port/--host/--allowed-hosts/--image-responses).
    assert.equal(FLAG_SPECS.filter((f) => f.kind !== "boolean").length, 74);
    assert.equal(FLAG_SPECS.filter((f) => f.kind === "boolean").length, 44);
    assert.equal(Object.keys(VALUE_FLAGS).length, 74);
    assert.equal(Object.keys(BOOLEAN_FLAGS).length, 44);

    for (const spec of FLAG_SPECS) {
      assert.ok(spec.name.startsWith("--") || spec.name.startsWith("-"), "flag needs dashes");
      assert.ok(spec.field.length > 0, `${spec.name} needs a field`);
      if (spec.kind === "boolean") {
        assert.ok(BOOLEAN_FLAGS[spec.name], `missing boolean map entry ${spec.name}`);
        assert.equal(BOOLEAN_FLAGS[spec.name].field, spec.field);
      } else {
        assert.ok(VALUE_FLAGS[spec.name], `missing value map entry ${spec.name}`);
        assert.equal(VALUE_FLAGS[spec.name].field, spec.field);
      }
    }
  });

  it("preserves special parser semantics", () => {
    assert.equal(VALUE_FLAGS["--jq"].alsoJson, true);
    assert.equal(VALUE_FLAGS["--header"].repeatable, true);
    assert.equal(VALUE_FLAGS["-d"].field, "depth");
    assert.equal(VALUE_FLAGS["--depth"].field, "depth");
    assert.equal(VALUE_FLAGS["-s"].field, "selector");
    assert.equal(VALUE_FLAGS["--selector"].field, "selector");
    assert.equal(BOOLEAN_FLAGS["-h"].field, "help");
    assert.equal(BOOLEAN_FLAGS["--help"].field, "help");
    assert.equal(BOOLEAN_FLAGS["-v"].field, "version");
    assert.equal(BOOLEAN_FLAGS["--version"].field, "version");

    assert.equal(parseNonNegativeIndex("1"), 1);
    assert.throws(
      () => parseNonNegativeIndex("-1"),
      /--nth must be a non-negative integer/,
    );
  });

  it("derives the site raw-argv skip sets from FLAG_SPECS", () => {
    const expectedValueFlags = Object.keys(VALUE_FLAGS)
      .filter((name) => name.startsWith("--"))
      .map((name) => name.slice(2));
    assert.deepEqual([...SITE_VALUE_FLAGS].sort(), [...new Set(expectedValueFlags)].sort());
    // Must include newly added global value flags such as session, timeout, header, etc.
    for (const flag of ["session", "timeout", "cdp-host", "tab", "jq", "id", "status"]) {
      assert.ok(SITE_VALUE_FLAGS.has(flag), `expected SITE_VALUE_FLAGS to contain "${flag}"`);
    }

    const expectedBooleanFlags = Object.keys(BOOLEAN_FLAGS)
      .filter((name) => name.startsWith("--"))
      .map((name) => name.slice(2));
    assert.deepEqual([...SITE_BOOLEAN_FLAGS].sort(), [...new Set(expectedBooleanFlags)].sort());

    const expectedShortValueFlags = Object.keys(VALUE_FLAGS)
      .filter((name) => name.startsWith("-") && !name.startsWith("--"))
      .map((name) => name.slice(1));
    assert.deepEqual([...SITE_SHORT_VALUE_FLAGS].sort(), [...new Set(expectedShortValueFlags)].sort());

    const expectedShortBooleanFlags = Object.keys(BOOLEAN_FLAGS)
      .filter((name) => name.startsWith("-") && !name.startsWith("--"))
      .map((name) => name.slice(1));
    assert.deepEqual([...SITE_SHORT_BOOLEAN_FLAGS].sort(), [...new Set(expectedShortBooleanFlags)].sort());

    // The legacy export in site-args.ts must stay in sync.
    assert.deepEqual([...CLI_VALUE_FLAGS].sort(), [...SITE_VALUE_FLAGS].sort());
  });

  it("tracks subcommand-level --tab requirements for record start and auth login", () => {
    assert.equal(isSubcommandTabRequired("record", "start"), true);
    assert.equal(isSubcommandTabRequired("record", "stop"), false);
    assert.equal(isSubcommandTabRequired("record", "status"), false);
    assert.equal(isSubcommandTabRequired("auth", "login"), true);
    assert.equal(isSubcommandTabRequired("auth", "list"), false);
    assert.equal(isSubcommandTabRequired("trace", "start"), false);
  });

  it("classifies unknown long flags but does not reject them (#158 contract)", () => {
    assert.equal(classifyUnknownLongFlag("--bogus"), "--bogus");
    assert.equal(classifyUnknownLongFlag("--bogus=value"), "--bogus");
    assert.equal(classifyUnknownLongFlag("--tab"), undefined);
    assert.equal(classifyUnknownLongFlag("-100"), undefined);
    assert.equal(classifyUnknownLongFlag("-hello"), undefined);

    // Runtime behavior: an unknown long token after a positional is still
    // kept as a positional argument (not a parse error). This is the
    // deliberate #158 behavior the registry must not silently flip.
    const parsed = parseArgs(["node", "bb-browser", "fill", "@e", "--bogus", "--tab", "t1"]);
    assert.deepEqual(parsed.args, ["@e", "--bogus"]);
  });
});
