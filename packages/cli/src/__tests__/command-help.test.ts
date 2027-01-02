import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getCommandHelp, CLI_COMMAND_HELP_KEYS } from "../command-help.js";

const CLI_COMMANDS = [
  "open", "batch", "goto", "snap", "click", "dblclick", "drag", "mouse",
  "hover", "fill", "type", "get", "read", "find", "screenshot", "pdf",
  "press", "scroll", "resize", "emulate", "back", "forward", "reload", "close", "check", "uncheck",
  "select", "upload", "download", "clipboard", "eval", "wait", "daemon", "tab", "session", "auth", "status", "frame",
  "dialog", "network", "console", "errors", "cookies", "storage", "state", "source", "trace", "record", "init-script", "site",
  "config", "mcp", "skills", "doctor", "profiles", "guide", "star",
];

describe("per-command help", () => {
  it("has a help page for every CLI command", () => {
    for (const command of CLI_COMMANDS) {
      const help = getCommandHelp(command);
      assert.ok(help, `missing help for ${command}`);
      assert.match(help, /用法:/, `${command} help should show usage`);
    }
    assert.deepEqual([...CLI_COMMAND_HELP_KEYS].sort(), [...CLI_COMMANDS].sort());
  });

  it("documents screenshot flags without dumping the global manual", () => {
    const help = getCommandHelp("screenshot")!;
    assert.match(help, /bb-browser screenshot \[path\]/);
    for (const flag of ["--full", "--wait-for <js>", "--wait-network-idle", "--timeout <ms>", "--tab <tabId>"]) {
      assert.ok(help.includes(flag), `screenshot help missing ${flag}`);
    }
    assert.ok(!help.includes("bb-browser - AI Agent 浏览器自动化工具"), "must not print global help");
  });

  it("documents wait flags for navigation, snapshot, form, and key commands (#201/#290)", () => {
    for (const command of ["open", "goto", "snap", "click", "dblclick", "fill", "type", "press"]) {
      const help = getCommandHelp(command)!;
      for (const flag of ["--wait-for <js>", "--wait-network-idle", "--timeout <ms>"]) {
        assert.ok(help.includes(flag), `${command} help missing ${flag}`);
      }
    }
  });

  it("documents snap --diff and its baseline semantics (#292)", () => {
    const help = getCommandHelp("snap")!;
    assert.ok(help.includes("--diff"));
    assert.match(help, /与该标签页最近一次兼容快照比较/);
  });

  it("documents standalone wait command modes and flags (#290)", () => {
    const help = getCommandHelp("wait")!;
    for (const flag of [
      "--state <state>",
      "--text <str>",
      "--url <pattern>",
      "--load <state>",
      "--fn <js>",
      "--timeout <ms>",
      "--tab <tabId>",
    ]) {
      assert.ok(help.includes(flag), `wait help missing ${flag}`);
    }
    assert.ok(help.includes("六种模式互斥"), "wait help should state modes are mutually exclusive");
    assert.ok(help.includes("固定毫秒"), "wait help should document the fixed-ms mode");
    assert.ok(help.includes("不需要 --tab"), "wait help should document local ms mode without --tab");
  });

  it("documents that an open wait timeout keeps the tab and prints its id (#208)", () => {
    const help = getCommandHelp("open")!;
    assert.ok(help.includes("不会自动关闭"), "open help should state the tab is retained");
    assert.ok(help.includes("error.tab"), "open help should document JSON error.tab");
    assert.ok(help.includes("tab: <id>"), "open help should document text tab line");
    assert.ok(help.includes("close --tab <id>"), "open help should give the close recovery");
  });

  it("documents eval --timeout and its default env override", () => {
    const help = getCommandHelp("eval")!;
    assert.match(help, /bb-browser eval "<js>".*--timeout <ms>/);
    assert.ok(help.includes("--timeout <ms>"));
    assert.ok(help.includes("BB_BROWSER_TIMEOUT"));
    assert.ok(help.includes("--args <json>"));
  });

  it("documents eval top-level scope and --scoped (#181)", () => {
    const help = getCommandHelp("eval")!;
    assert.ok(help.includes("--scoped"));
    assert.match(help, /顶层 const\/let\/class 会持久保留/);
    assert.match(help, /IIFE/);
    assert.match(help, /--scoped.*独立函数作用域/);
  });

  it("documents eval --file/--stdin/`-` sources and mutual exclusion (#356)", () => {
    const help = getCommandHelp("eval")!;
    assert.ok(help.includes("--file <path>"));
    assert.ok(help.includes("--stdin"));
    assert.ok(help.includes("eval -"));
    assert.match(help, /四选一/);
    assert.match(help, /互斥/);
    assert.match(help, /batch --stdin/);
    assert.match(help, /BOM/);

    // New copy has an English overlay; the English help must not leak the
    // translated Chinese note.
    const en = getCommandHelp("eval", "en")!;
    assert.ok(en.includes("--file <path>"));
    assert.ok(en.includes("--stdin"));
    assert.match(en, /Exactly one script source/);
    assert.doesNotMatch(en, /脚本来源四选一/);
  });

  it("documents upload --nth and selector behavior (#182)", () => {
    const help = getCommandHelp("upload")!;
    assert.ok(help.includes("--nth <index>"));
    assert.ok(help.includes("--selector <sel>"));
    assert.match(help, /默认第 0 个/);
  });

  it("documents network --with-body preview limit and --json (#195)", () => {
    const help = getCommandHelp("network")!;
    assert.ok(help.includes("--with-body"));
    assert.match(help, /200 字符/);
    assert.match(help, /--json/);
  });

  it("documents the post-navigation bodyError limitation in zh and en (#358)", () => {
    const zh = getCommandHelp("network")!;
    assert.ok(zh.includes("--with-body"));
    assert.match(zh, /导航前查询/);
    assert.match(zh, /bodyError/);
    assert.match(zh, /No resource with given identifier found/);
    assert.match(zh, /Network.getResponseBody/);

    const en = getCommandHelp("network", "en")!;
    assert.match(
      en,
      /query immediately after the request completes and before navigation/i,
    );
    assert.match(en, /bodyError/);
    assert.match(en, /Network.getResponseBody/);
    // The translated option and note must not leak the Chinese source copy.
    assert.doesNotMatch(en, /响应体在查询时实时获取/);
    assert.doesNotMatch(en, /请在提交\/请求完成后/);
  });

  it("documents daemon foreground mode and forwarded daemon options", () => {
    const help = getCommandHelp("daemon")!;
    assert.match(help, /daemon --foreground/);
    assert.match(help, /daemon run/);
    assert.ok(help.includes("--foreground"));
    assert.ok(help.includes("--host <host>"));
    assert.ok(help.includes("--cdp-port <port>"));
  });

  it("documents config update-interval and its default (#199)", () => {
    const help = getCommandHelp("config")!;
    assert.match(help, /bb-browser config set update-interval <duration>/);
    assert.match(help, /默认 6h/);
    assert.match(help, /BB_BROWSER_UPDATE_INTERVAL/);
  });

  it("documents clipboard, extended get, scroll targeting, and dialog controls", () => {
    const clipboardHelp = getCommandHelp("clipboard")!;
    assert.match(clipboardHelp, /clipboard read/);
    assert.match(clipboardHelp, /clipboard write <text>/);

    const getHelp = getCommandHelp("get")!;
    assert.match(getHelp, /get attr <name> <ref>/);
    assert.match(getHelp, /get count <selector>/);
    assert.match(getHelp, /get box <ref\|selector>/);

    const scrollHelp = getCommandHelp("scroll")!;
    assert.match(scrollHelp, /scroll into-view <ref\|selector>/);
    assert.ok(scrollHelp.includes("--selector <sel>"));

    const dialogHelp = getCommandHelp("dialog")!;
    assert.match(dialogHelp, /dialog status/);
    assert.match(dialogHelp, /dialog disarm/);
  });

  it("resolves aliases and returns null for unknown commands", () => {
    assert.equal(getCommandHelp("snapshot"), getCommandHelp("snap"));
    assert.equal(getCommandHelp("nope"), null);
    assert.equal(getCommandHelp(null), null);
  });

  it("documents batch flags and URL-less open", () => {
    const batchHelp = getCommandHelp("batch")!;
    assert.ok(batchHelp.includes("--stdin"));
    assert.ok(batchHelp.includes("--continue-on-error"));
    assert.ok(batchHelp.includes("--timeout <ms>"));

    const openHelp = getCommandHelp("open")!;
    assert.match(openHelp, /bb-browser open \[url\]/);
    assert.ok(openHelp.includes("about:blank"));
  });

  it("documents read flags for active-tab and direct-URL modes", () => {
    const readHelp = getCommandHelp("read")!;
    assert.match(readHelp, /bb-browser read --tab <tabId>/);
    assert.match(readHelp, /bb-browser read <url>/);
    for (const flag of ["--outline", "--filter <pattern>", "--selector <sel>", "--raw", "--llms <index|full>", "--require-md"]) {
      assert.ok(readHelp.includes(flag), `read help missing ${flag}`);
    }
  });
});
