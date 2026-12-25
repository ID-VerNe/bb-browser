/**
 * #158: CLI parseArgs swallowed values starting with `-`, ignored `--flag=value`,
 * and dropped `--` terminators. Also scroll pixel validation must reject invalid
 * values before daemon work.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseArgs } from "../parse-args.js";
import { scrollCommand } from "../commands/scroll.js";

function parse(...tokens: string[]) {
  return parseArgs(["node", "bb-browser", ...tokens]);
}

describe("parseArgs (#158)", () => {
  it("parses --nth strictly as a non-negative integer (#182)", () => {
    assert.equal(parse("upload", "input[type=file]", "a.pdf", "--nth", "1").flags.nth, 1);
    assert.equal(parse("upload", "--nth=0", "a.pdf").flags.nth, 0);
    for (const raw of ["-1", "1.5", "1abc", "", "   ", "9007199254740993"]) {
      assert.throws(
        () => parse("upload", "a.pdf", "--nth", raw),
        /--nth must be a non-negative integer/,
        `raw=${JSON.stringify(raw)}`,
      );
    }
  });

  it("keeps the default shape and normalizes command aliases", () => {
    const parsed = parse("snapshot", "--tab", "abc");
    assert.equal(parsed.command, "snap");
    assert.equal(parsed.commandIndex, 2);
    assert.deepEqual(parsed.args, []);
    assert.deepEqual(parsed.flags, {
      json: false,
      help: false,
      version: false,
      interactive: false,
      compact: false,
      tab: "abc",
    });
  });

  it("tracks commandIndex as the absolute argv offset even after global flags", () => {
    const parsed = parse("--json", "snap", "--tab=abc");
    assert.equal(parsed.command, "snap");
    assert.equal(parsed.commandIndex, 3);
    assert.equal(parsed.flags.json, true);
    assert.equal(parsed.flags.tab, "abc");
  });

  it("parses known boolean flags on commands that support them", () => {
    const snap = parse(
      "--json",
      "--openclaw",
      "--no-auto-update",
      "-i",
      "-c",
      "--wait-network-idle",
      "-h",
      "-v",
      "snap",
    );
    assert.equal(snap.command, "snap");
    assert.equal(snap.flags.json, true);
    assert.equal(snap.flags.openclaw, true);
    assert.equal(snap.flags.noAutoUpdate, true);
    assert.equal(snap.flags.interactive, true);
    assert.equal(snap.flags.compact, true);
    assert.equal(snap.flags.waitNetworkIdle, true);
    assert.equal(snap.flags.help, true);
    assert.equal(snap.flags.version, true);
    assert.deepEqual(snap.args, []);

    assert.equal(parse("screenshot", "--full", "--tab", "t1").flags.full, true);
    const net = parse("network", "requests", "--exclude-static", "--abort", "--with-body", "--tab", "t1");
    assert.equal(net.flags.excludeStatic, true);
    assert.equal(net.flags.abort, true);
    assert.equal(net.flags.withBody, true);
    assert.equal(parse("console", "--clear", "--tab", "t1").flags.clear, true);
  });

  it("parses --scoped as a boolean flag for eval (#181)", () => {
    assert.equal(parse("eval", "1+1", "--tab", "t1", "--scoped").flags.scoped, true);
    assert.equal(parse("eval", "1+1", "--tab", "t1", "--scoped=true").flags.scoped, true);
    assert.equal(parse("eval", "1+1", "--tab", "t1", "--scoped=false").flags.scoped, false);
    assert.throws(
      () => parse("eval", "1+1", "--scoped=maybe"),
      /Invalid boolean value for --scoped/,
    );
  });

  it("maps every known value flag to its existing field on commands that support it", () => {
    const snap = parse(
      "snap",
      "--port", "9222",
      "--cdp-host", "10.0.0.5",
      "--depth", "3",
      "--selector", ".x",
      "--tab", "t1",
      "--wait-for", "true",
      "--timeout", "5000",
    );
    assert.deepEqual(snap.args, []);
    assert.equal(snap.flags.port, 9222);
    assert.equal(snap.flags.cdpHost, "10.0.0.5");
    assert.equal(snap.flags.depth, 3);
    assert.equal(snap.flags.selector, ".x");
    assert.equal(snap.flags.tab, "t1");
    assert.equal(snap.flags.waitFor, "true");
    assert.equal(snap.flags.timeoutRaw, "5000");

    const site = parse("site", "recommend", "--jq", ".data", "--days", "7", "--id", "42");
    assert.equal(site.flags.json, true, "--jq implies --json");
    assert.equal(site.flags.jq, ".data");
    assert.equal(site.flags.days, 7);
    assert.equal(site.flags.id, "42");

    const evalParsed = parse("eval", "1+1", "--domain", "example.com", "--args", '{"a":1}');
    assert.equal(evalParsed.flags.domain, "example.com");
    assert.equal(evalParsed.flags.args, '{"a":1}');

    const upload = parse("upload", "input[type=file]", "a.pdf", "--nth", "1", "--tab", "t1");
    assert.equal(upload.flags.nth, 1);

    const net = parse(
      "network", "requests",
      "--since", "9",
      "--method", "GET",
      "--status", "200",
      "--filter", "api",
      "--limit", "5",
      "--body", '{"ok":true}',
      "--tab", "t1",
    );
    assert.equal(net.flags.since, "9");
    assert.equal(net.flags.method, "GET");
    assert.equal(net.flags.status, "200");
    assert.equal(net.flags.filter, "api");
    assert.equal(net.flags.limit, 5);
    assert.equal(net.flags.body, '{"ok":true}');

    const trace = parse("trace", "body", "--type", "request", "--request-id", "r1");
    assert.equal(trace.flags.type, "request");
    assert.equal(trace.flags["request-id"], "r1");
  });

  it("supports --cdp-port as a global alias for --port", () => {
    assert.equal(parse("snap", "--cdp-port", "9222", "--tab", "t1").flags.port, 9222);
    assert.equal(parse("snap", "--cdp-port=9333", "--tab", "t1").flags.port, 9333);
    assert.equal(parse("snap", "--port=9222", "--cdp-port=9444", "--tab", "t1").flags.port, 9444);
  });

  it("strictly validates integer flags (--port, --cdp-port, --depth, -d, --days, --limit)", () => {
    for (const [cmd, flag, valid, invalids] of [
      ["snap", "--port", "9222", ["abc", "0", "-1", "65536", "9222.5", "9222abc", "1e3", "", "   "]],
      ["snap", "--cdp-port", "9222", ["abc", "0", "-1", "65536", "9222.5", "9222abc", "1e3", "", "   "]],
      ["snap", "--depth", "0", ["abc", "-1", "1.5", "2px", "1e2", "", "   ", "9007199254740993"]],
      ["snap", "-d", "3", ["abc", "-1", "1.5", "2px", "", "   "]],
      ["site", "--days", "7", ["abc", "0", "-1", "7.5", "7d", "1e2", "", "   "]],
      ["network", "--limit", "10", ["abc", "0", "-5", "1.5", "10abc", "1e2", "", "   ", "9007199254740993"]],
    ] as const) {
      assert.doesNotThrow(() => parse(cmd, flag, valid));
      assert.doesNotThrow(() => parse(cmd, `${flag}=${valid}`));
      for (const bad of invalids) {
        assert.throws(
          () => parse(cmd, flag, bad),
          new RegExp(`${flag.replace("-", "\\-")} must be `),
          `${cmd} ${flag} ${JSON.stringify(bad)} should throw`,
        );
        assert.throws(
          () => parse(cmd, `${flag}=${bad}`),
          new RegExp(`${flag.replace("-", "\\-")} must be `),
          `${cmd} ${flag}=${JSON.stringify(bad)} should throw`,
        );
      }
    }
  });

  it("maps short value flags -d and -s", () => {
    const parsed = parse("snap", "-d", "2", "-s", "main");
    assert.equal(parsed.flags.depth, 2);
    assert.equal(parsed.flags.selector, "main");
    assert.deepEqual(parsed.args, []);
  });

  it("consumes flag-like values for value flags (--timeout -1)", () => {
    const parsed = parse("press", "Enter", "--timeout", "-1", "--tab", "t1");
    assert.equal(parsed.flags.timeoutRaw, "-1");
    assert.equal(parsed.flags.tab, "t1");
    assert.deepEqual(parsed.args, ["Enter"]);
  });

  it("consumes the next token unconditionally even if it is a known flag", () => {
    const parsed = parse("press", "Enter", "--timeout", "--json", "--tab", "t1");
    assert.equal(parsed.flags.timeoutRaw, "--json");
    assert.equal(parsed.flags.json, false, "--json was a value, not a global flag");
    assert.equal(parsed.flags.tab, "t1");
    assert.deepEqual(parsed.args, ["Enter"]);
  });

  it("keeps single-dash positional tokens (scroll/fill/type/eval) while rejecting unknown --flags", () => {
    assert.deepEqual(parse("scroll", "down", "-100", "--tab", "t1").args, ["down", "-100"]);
    assert.deepEqual(parse("fill", "@e", "-hello", "--tab", "t1").args, ["@e", "-hello"]);
    assert.deepEqual(parse("type", "@e", "-foo", "--tab", "t1").args, ["@e", "-foo"]);
    assert.deepEqual(parse("eval", "-1+2", "--tab", "t1").args, ["-1+2"]);
    assert.throws(
      () => parse("fill", "@e", "--bogus", "--tab", "t1"),
      /Unknown flag: --bogus/,
    );
    assert.throws(
      () => parse("snap", "--compcat", "--tab", "t1"),
      /Unknown flag: --compcat/,
    );
  });

  it("does not let unknown single-dash tokens before a command break command detection", () => {
    const parsed = parse("-x", "fill", "@e", "--tab", "t1");
    assert.equal(parsed.command, "fill");
    assert.equal(parsed.commandIndex, 3);
    assert.deepEqual(parsed.args, ["-x", "@e"]);
  });

  it("duplicate flags: last one wins", () => {
    const parsed = parse(
      "snap",
      "--tab", "first",
      "--tab", "second",
      "--timeout", "1",
      "--timeout", "-1",
      "--selector", ".one",
      "-s", ".two",
    );
    assert.equal(parsed.flags.tab, "second");
    assert.equal(parsed.flags.timeoutRaw, "-1");
    assert.equal(parsed.flags.selector, ".two");

    const site = parse("site", "recommend", "--jq", ".a", "--jq", ".b");
    assert.equal(site.flags.jq, ".b");
    assert.equal(site.flags.json, true);
  });

  it("supports --flag=value for value flags", () => {
    const snap = parse("snap", "--tab=abc", "--timeout=5000");
    assert.equal(snap.flags.tab, "abc");
    assert.equal(snap.flags.timeoutRaw, "5000");

    const net = parse("network", "requests", "--filter=api", "--limit=5", "--tab=abc");
    assert.equal(net.flags.filter, "api");
    assert.equal(net.flags.limit, 5);

    const site = parse("site", "twitter/search", "--jq=.data");
    assert.equal(site.flags.jq, ".data");
    assert.equal(site.flags.json, true);
  });

  it("supports --flag=true|false for boolean flags", () => {
    const on = parse("screenshot", "--full=true", "--json=true", "--tab", "t1");
    assert.equal(on.flags.full, true);
    assert.equal(on.flags.json, true);

    const off = parse("screenshot", "--full=false", "--json=false", "--tab", "t1");
    assert.equal(off.flags.full, false);
    assert.equal(off.flags.json, false);
  });

  it("throws a clear error for invalid boolean values", () => {
    assert.throws(
      () => parse("screenshot", "--full=maybe"),
      /Invalid boolean value for --full: "maybe" \(expected true or false\)/,
    );
    assert.throws(() => parse("--json=1"), /Invalid boolean value for --json/);
    assert.throws(() => parse("--full="), /Invalid boolean value for --full: ""/);
  });

  it("rejects trailing value flags with no following value", () => {
    for (const argv of [
      ["snap", "--tab"],
      ["network", "requests", "--limit"],
      ["network", "requests", "--filter"],
      ["site", "--jq"],
      ["snap", "--port"],
      ["snap", "--cdp-port"],
      ["snap", "--cdp-host"],
    ]) {
      const flag = argv[argv.length - 1];
      assert.throws(
        () => parse(...argv),
        new RegExp(`Missing value for ${flag.replace("-", "\\-")}`),
        `${argv.join(" ")} should throw`,
      );
    }
  });

  it("rejects known flags that do not belong to the active command", () => {
    assert.throws(
      () => parse("snap", "--full", "--tab", "t1"),
      /Flag --full is not supported by command "snap"/,
    );
    assert.throws(
      () => parse("click", "@1", "-c", "--tab", "t1"),
      /Flag -c is not supported by command "click"/,
    );
    assert.throws(
      () => parse("console", "--limit", "5", "--tab", "t1"),
      /Flag --limit is not supported by command "console"/,
    );
    assert.throws(
      () => parse("status", "--tab", "t1"),
      /Flag --tab is not supported by command "status"/,
    );
    assert.throws(
      () => parse("snap", "--jq", ".x", "--tab", "t1"),
      /--jq 仅支持 site 命令（当前命令: snap）/,
    );
  });

  it("preserves passthrough mode for daemon options", () => {
    const run = parse("daemon", "run", "--host", "0.0.0.0", "--port", "19824", "--cdp-port", "9222", "--no-chrome");
    assert.equal(run.command, "daemon");
    assert.equal(run.flags.port, 9222);
    assert.ok(run.args.includes("run"));
    assert.ok(run.args.includes("--host"));
    assert.ok(run.args.includes("0.0.0.0"));
    assert.ok(run.args.includes("--no-chrome"));

    const fg = parse("daemon", "--foreground", "--hub", "https://hub.example.com", "--hub-token", "tok");
    assert.equal(fg.command, "daemon");
    assert.ok(fg.args.includes("--foreground"));
    assert.ok(fg.args.includes("--hub"));
  });

  it("treats everything after `--` as positional verbatim", () => {
    const parsed = parse("fill", "@e", "--", "--json");
    assert.equal(parsed.command, "fill");
    assert.deepEqual(parsed.args, ["@e", "--json"]);
    assert.equal(parsed.flags.json, false);

    const multiple = parse("fill", "@e", "--", "--", "-x", "--timeout", "5");
    assert.deepEqual(multiple.args, ["@e", "--", "-x", "--timeout", "5"]);
    assert.equal(multiple.flags.timeoutRaw, undefined);

    const dashHello = parse("fill", "@e", "--tab", "t1", "--", "-hello");
    assert.deepEqual(dashHello.args, ["@e", "-hello"]);
    assert.equal(dashHello.flags.tab, "t1");
  });

  it("keeps site unknown flags as passthrough args while consuming known global flags", () => {
    const adapter = parse("site", "twitter/search", "AI", "--sort_type", "latest");
    assert.equal(adapter.command, "site");
    assert.deepEqual(adapter.args, ["twitter/search", "AI", "--sort_type", "latest"]);

    const global = parse("site", "isagentos/tasks", "--tab", "abc", "--status", "FAIL", "--id", "42");
    assert.equal(global.flags.tab, "abc");
    assert.equal(global.flags.status, "FAIL");
    assert.equal(global.flags.id, "42");
    assert.deepEqual(global.args, ["isagentos/tasks"]);

    // --flag=value 同名布尔选项对 site 只是 adapter 参数，不按全局布尔校验。
    const passthrough = parse("site", "some/adapter", "--full=all", "--json=1");
    assert.deepEqual(passthrough.args, ["some/adapter", "--full=all", "--json=1"]);

    // 外部命令的整型 flag（如 --limit all）在 site 上透传给 adapter，不误报。
    const foreignInt = parse("site", "some/adapter", "--limit", "all");
    assert.deepEqual(foreignInt.args, ["some/adapter", "--limit", "all"]);
  });
});

describe("scroll pixel validation (#158)", () => {
  for (const bad of ["-100", "100abc", "0", "3.5", "", "+5", "1e3", "99999999999999999999"]) {
    it(`rejects ${JSON.stringify(bad)} before ensuring the daemon`, async () => {
      await assert.rejects(
        scrollCommand("down", bad, { tabId: "ab12", json: true }),
        (error: unknown) => error instanceof Error && error.message === `无效的像素值: ${bad}`,
      );
    });
  }
});
