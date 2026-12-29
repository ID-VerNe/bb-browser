/**
 * #158: CLI parseArgs swallowed values starting with `-`, ignored `--flag=value`,
 * and dropped `--` terminators. Also scroll pixel validation must reject invalid
 * values before daemon work.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseArgs } from "../parse-args.js";
import { buildClickRequest } from "../commands/click.js";
import { buildFillRequest } from "../commands/fill.js";
import { buildTypeRequest } from "../commands/type.js";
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

  it("parses known boolean flags", () => {
    const parsed = parse(
      "--json",
      "--openclaw",
      "--no-auto-update",
      "-i",
      "-c",
      "--full",
      "--wait-network-idle",
      "--exclude-static",
      "--abort",
      "--with-body",
      "--clear",
      "-h",
      "-v",
      "snap",
    );
    assert.equal(parsed.command, "snap");
    assert.equal(parsed.flags.json, true);
    assert.equal(parsed.flags.openclaw, true);
    assert.equal(parsed.flags.noAutoUpdate, true);
    assert.equal(parsed.flags.interactive, true);
    assert.equal(parsed.flags.compact, true);
    assert.equal(parsed.flags.full, true);
    assert.equal(parsed.flags.waitNetworkIdle, true);
    assert.equal(parsed.flags.excludeStatic, true);
    assert.equal(parsed.flags.abort, true);
    assert.equal(parsed.flags.withBody, true);
    assert.equal(parsed.flags.clear, true);
    assert.equal(parsed.flags.help, true);
    assert.equal(parsed.flags.version, true);
    assert.deepEqual(parsed.args, []);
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

  it("parses eval --file as a value flag and --stdin as boolean (#356)", () => {
    const file = parse("eval", "--file", "inspect.js", "--tab", "t1");
    assert.equal(file.flags.file, "inspect.js");
    assert.deepEqual(file.args, []);

    const inline = parse("eval", "--file=./x.js", "--tab", "t1");
    assert.equal(inline.flags.file, "./x.js");
    assert.deepEqual(inline.args, []);

    const stdin = parse("eval", "--stdin", "--tab", "t1");
    assert.equal(stdin.flags.stdin, true);
    assert.deepEqual(stdin.args, []);
  });

  it("keeps a lone `-` as a positional stdin marker for eval (#356)", () => {
    const parsed = parse("eval", "-", "--tab", "t1");
    assert.deepEqual(parsed.args, ["-"]);
    assert.equal(parsed.flags.file, undefined);
    assert.equal(parsed.flags.stdin, undefined);
  });

  it("maps every known value flag to its existing field", () => {
    const parsed = parse(
      "snap",
      "--jq", ".data",
      "--port", "9222",
      "--cdp-host", "10.0.0.5",
      "--depth", "3",
      "--selector", ".x",
      "--days", "7",
      "--id", "42",
      "--tab", "t1",
      "--domain", "example.com",
      "--wait-for", "true",
      "--timeout", "5000",
      "--nth", "1",
      "--args", '{"a":1}',
      "--since", "9",
      "--method", "GET",
      "--status", "200",
      "--type", "request",
      "--filter", "api",
      "--limit", "5",
      "--request-id", "r1",
      "--body", '{"ok":true}',
    );
    assert.deepEqual(parsed.args, []);
    assert.equal(parsed.flags.json, true, "--jq implies --json");
    assert.equal(parsed.flags.jq, ".data");
    assert.equal(parsed.flags.port, 9222);
    assert.equal(parsed.flags.cdpHost, "10.0.0.5");
    assert.equal(parsed.flags.depth, 3);
    assert.equal(parsed.flags.selector, ".x");
    assert.equal(parsed.flags.days, 7);
    assert.equal(parsed.flags.id, "42");
    assert.equal(parsed.flags.tab, "t1");
    assert.equal(parsed.flags.domain, "example.com");
    assert.equal(parsed.flags.waitFor, "true");
    assert.equal(parsed.flags.timeoutRaw, "5000");
    assert.equal(parsed.flags.nth, 1);
    assert.equal(parsed.flags.args, '{"a":1}');
    assert.equal(parsed.flags.since, "9");
    assert.equal(parsed.flags.method, "GET");
    assert.equal(parsed.flags.status, "200");
    assert.equal(parsed.flags.type, "request");
    assert.equal(parsed.flags.filter, "api");
    assert.equal(parsed.flags.limit, 5);
    assert.equal(parsed.flags["request-id"], "r1");
    assert.equal(parsed.flags.body, '{"ok":true}');
  });

  it("maps short value flags -d and -s", () => {
    const parsed = parse("snap", "-d", "2", "-s", "main");
    assert.equal(parsed.flags.depth, 2);
    assert.equal(parsed.flags.selector, "main");
    assert.deepEqual(parsed.args, []);
  });

  it("parses snap --diff boolean values (#292)", () => {
    assert.equal(parse("snap", "--diff", "--tab", "t1").flags.diff, true);
    assert.equal(parse("snap", "--diff=true", "--tab", "t1").flags.diff, true);
    assert.equal(parse("snap", "--diff=false", "--tab", "t1").flags.diff, false);
    assert.throws(
      () => parse("snap", "--diff=maybe", "--tab", "t1"),
      /Invalid boolean value for --diff/,
    );
  });

  it("consumes flag-like values for value flags (--timeout -1)", () => {
    const parsed = parse("press", "Enter", "--timeout", "-1", "--tab", "t1");
    assert.equal(parsed.flags.timeoutRaw, "-1");
    assert.equal(parsed.flags.tab, "t1");
    assert.deepEqual(parsed.args, ["Enter"]);
  });

  it("consumes the next token unconditionally even if it is a known flag", () => {
    const parsed = parse("fill", "@e", "--timeout", "--json", "--tab", "t1");
    assert.equal(parsed.flags.timeoutRaw, "--json");
    assert.equal(parsed.flags.json, false, "--json was a value, not a global flag");
    assert.equal(parsed.flags.tab, "t1");
    assert.deepEqual(parsed.args, ["@e"]);
  });

  it("keeps non-site dash tokens as positional args (scroll/fill/type/eval)", () => {
    assert.deepEqual(parse("scroll", "down", "-100", "--tab", "t1").args, ["down", "-100"]);
    assert.deepEqual(parse("fill", "@e", "-hello", "--tab", "t1").args, ["@e", "-hello"]);
    assert.deepEqual(parse("type", "@e", "-foo", "--tab", "t1").args, ["@e", "-foo"]);
    assert.deepEqual(parse("eval", "-1+2", "--tab", "t1").args, ["-1+2"]);
    assert.deepEqual(parse("fill", "@e", "--bogus", "--tab", "t1").args, ["@e", "--bogus"]);
  });

  it("does not let unknown dash tokens before a command break command detection", () => {
    const parsed = parse("-x", "fill", "@e", "--tab", "t1");
    assert.equal(parsed.command, "fill");
    assert.equal(parsed.commandIndex, 3);
    assert.deepEqual(parsed.args, ["-x", "@e"]);
  });

  it("duplicate flags: last one wins", () => {
    const parsed = parse(
      "snap",
      "--jq", ".a",
      "--jq", ".b",
      "--tab", "first",
      "--tab", "second",
      "--timeout", "1",
      "--timeout", "-1",
      "--selector", ".one",
      "-s", ".two",
    );
    assert.equal(parsed.flags.jq, ".b");
    assert.equal(parsed.flags.json, true);
    assert.equal(parsed.flags.tab, "second");
    assert.equal(parsed.flags.timeoutRaw, "-1");
    assert.equal(parsed.flags.selector, ".two");
  });

  it("supports --flag=value for value flags", () => {
    const parsed = parse("snap", "--tab=abc", "--timeout=5000", "--limit=5", "--jq=.data");
    assert.equal(parsed.flags.tab, "abc");
    assert.equal(parsed.flags.timeoutRaw, "5000");
    assert.equal(parsed.flags.limit, 5);
    assert.equal(parsed.flags.jq, ".data");
    assert.equal(parsed.flags.json, true);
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

  it("leaves value unset when a value flag is the last token (preserved behavior)", () => {
    const parsed = parse("snap", "--tab");
    assert.equal(parsed.flags.tab, undefined);
    assert.deepEqual(parsed.args, []);
    const jqOnly = parse("snap", "--jq");
    assert.equal(jqOnly.flags.jq, undefined);
    assert.equal(jqOnly.flags.json, false);
  });

  it("treats everything after `--` as positional verbatim", () => {
    const parsed = parse("fill", "@e", "--", "--json");
    assert.equal(parsed.command, "fill");
    assert.deepEqual(parsed.args, ["@e", "--json"]);
    assert.equal(parsed.flags.json, false);

    const multiple = parse("fill", "@e", "--", "--", "-x", "--timeout", "5");
    assert.deepEqual(multiple.args, ["@e", "--", "-x", "--timeout", "5"]);
    assert.equal(multiple.flags.timeoutRaw, undefined);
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

    const rawEnv = parse("site", "hackernews/top", "--raw-envelope", "--jq", ".data.posts[0].title");
    assert.equal(rawEnv.flags.rawEnvelope, true);
    assert.equal(rawEnv.flags.jq, ".data.posts[0].title");
    assert.equal(rawEnv.flags.json, true);
    assert.deepEqual(rawEnv.args, ["hackernews/top"]);
  });

  it("parses clipboard, get attr/count/box, scroll into-view/--selector, and dialog status/disarm", () => {
    const clipWrite = parse("clipboard", "write", "Hello, world", "--tab", "t1");
    assert.equal(clipWrite.command, "clipboard");
    assert.deepEqual(clipWrite.args, ["write", "Hello, world"]);
    assert.equal(clipWrite.flags.tab, "t1");

    const getAttr = parse("get", "attr", "href", "@3", "--tab", "t1");
    assert.equal(getAttr.command, "get");
    assert.deepEqual(getAttr.args, ["attr", "href", "@3"]);

    const getCount = parse("get", "count", ".item", "--tab", "t1");
    assert.equal(getCount.command, "get");
    assert.deepEqual(getCount.args, ["count", ".item"]);

    const scrollIntoView = parse("scroll", "into-view", "#footer", "--tab", "t1");
    assert.equal(scrollIntoView.command, "scroll");
    assert.deepEqual(scrollIntoView.args, ["into-view", "#footer"]);

    const scrollContainer = parse("scroll", "down", "400", "--selector", ".list", "--tab", "t1");
    assert.equal(scrollContainer.command, "scroll");
    assert.deepEqual(scrollContainer.args, ["down", "400"]);
    assert.equal(scrollContainer.flags.selector, ".list");

    const dialogStatus = parse("dialog", "status", "--json", "--tab", "t1");
    assert.equal(dialogStatus.command, "dialog");
    assert.deepEqual(dialogStatus.args, ["status"]);
    assert.equal(dialogStatus.flags.json, true);
  });

  it("parses --force and serializes it on click, fill, and type requests", () => {
    assert.equal(parse("click", "@1", "--force").flags.force, true);
    assert.equal(parse("click", "@1", "--force=true").flags.force, true);
    assert.equal(parse("click", "@1", "--force=false").flags.force, false);
    assert.throws(
      () => parse("click", "@1", "--force=maybe"),
      /Invalid boolean value for --force/,
    );

    assert.deepEqual(buildClickRequest(parse("click", "@1", "--force", "--tab", "t1")), {
      method: "click",
      ref: "1",
      force: true,
      tabId: "t1",
    });
    assert.deepEqual(buildClickRequest(parse("click", "@1", "--tab", "t1")), {
      method: "click",
      ref: "1",
      tabId: "t1",
    });
    assert.deepEqual(buildFillRequest(parse("fill", "@2", "hello", "--force", "--tab", "t1")), {
      method: "fill",
      ref: "2",
      text: "hello",
      force: true,
      tabId: "t1",
    });
    assert.deepEqual(buildTypeRequest(parse("type", "@3", "world", "--force", "--tab", "t1")), {
      method: "type",
      ref: "3",
      text: "world",
      force: true,
      tabId: "t1",
    });
  });

  it("parses skills flags and normalizes the skill alias (#287)", () => {
    const list = parse("skill", "list", "--json");
    assert.equal(list.command, "skills");
    assert.deepEqual(list.args, ["list"]);
    assert.equal(list.flags.json, true);

    const get = parse("skills", "get", "bb-browser", "--ref", "site-system.md");
    assert.equal(get.command, "skills");
    assert.deepEqual(get.args, ["get", "bb-browser"]);
    assert.equal(get.flags.ref, "site-system.md");

    const install = parse(
      "skills",
      "install",
      "all",
      "--target",
      "all",
      "--global",
      "--dir",
      "/tmp/skills",
      "--force",
      "--json",
    );
    assert.equal(install.args[0], "install");
    assert.equal(install.flags.target, "all");
    assert.equal(install.flags.dir, "/tmp/skills");
    assert.equal(install.flags.global, true);
    assert.equal(install.flags.force, true);
    assert.equal(install.flags.json, true);

    const equals = parse("skills", "install", "bb-browser", "--target=claude");
    assert.equal(equals.flags.target, "claude");
  });
});

describe("doctor flags (#291)", () => {
  it("parses --json and the explicit CDP target flags", () => {
    const parsed = parse(
      "doctor",
      "--json",
      "--cdp-host",
      "127.0.0.1",
      "--port",
      "9222",
    );
    assert.equal(parsed.command, "doctor");
    assert.equal(parsed.flags.json, true);
    assert.equal(parsed.flags.cdpHost, "127.0.0.1");
    assert.equal(parsed.flags.port, 9222);
  });

  it("accepts doctor with no flags", () => {
    const parsed = parse("doctor");
    assert.equal(parsed.command, "doctor");
    assert.equal(parsed.flags.json, false);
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
