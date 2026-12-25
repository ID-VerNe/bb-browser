import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getCommandHelp, CLI_COMMAND_HELP_KEYS } from "../command-help.js";
import {
  COMMAND_REGISTRY,
  FLAG_BY_NAME,
  FLAG_REGISTRY,
  formatFlagLabel,
  getAllowedFlagTokensForCommand,
  renderGlobalOptionsHelp,
} from "../command-registry.js";
import { parseArgs } from "../parse-args.js";

const CLI_COMMANDS = [
  "open", "goto", "snap", "click", "hover", "fill", "type", "get", "screenshot",
  "press", "scroll", "back", "forward", "reload", "close", "check", "uncheck",
  "select", "upload", "download", "eval", "daemon", "tab", "status", "frame",
  "dialog", "network", "console", "errors", "cookies", "source", "trace", "site",
  "config", "guide", "star",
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

  it("documents wait flags for navigation and snapshot commands (#201)", () => {
    for (const command of ["open", "snap", "click"]) {
      const help = getCommandHelp(command)!;
      for (const flag of ["--wait-for <js>", "--wait-network-idle", "--timeout <ms>"]) {
        assert.ok(help.includes(flag), `${command} help missing ${flag}`);
      }
    }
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

  it("resolves aliases and returns null for unknown commands", () => {
    assert.equal(getCommandHelp("snapshot"), getCommandHelp("snap"));
    assert.equal(getCommandHelp("nope"), null);
    assert.equal(getCommandHelp(null), null);
  });

  it("describes snap -c, --compact accurately in both snap --help and global options", () => {
    const snapHelp = getCommandHelp("snap")!;
    const globalOptions = renderGlobalOptionsHelp();
    for (const [label, text] of [["snap --help", snapHelp], ["global options", globalOptions]] as const) {
      assert.ok(text.includes("-c, --compact"), `${label} should list -c, --compact`);
      assert.match(text, /省略 <tag> 后缀/, `${label} should describe omitting <tag> suffixes`);
      assert.match(text, /截断长度/, `${label} should describe shorter truncation limits`);
      assert.ok(!text.includes("移除空结构节点"), `${label} must not claim compact removes empty structural nodes`);
    }
  });

  it("distinguishes Chrome CDP port from daemon HTTP port in global and daemon help", () => {
    const globalOptions = renderGlobalOptionsHelp();
    assert.ok(globalOptions.includes("--cdp-port, --port <n>"));
    assert.match(globalOptions, /Chrome CDP 端口/);
    assert.match(globalOptions, /daemon HTTP 端口/);

    const daemonHelp = getCommandHelp("daemon")!;
    assert.ok(daemonHelp.includes("-p, --port <port>"));
    assert.match(daemonHelp, /daemon HTTP 监听端口/);
    assert.ok(daemonHelp.includes("--cdp-port <port>"));
    assert.match(daemonHelp, /Chrome CDP 端口/);
  });

  it("keeps global help, per-command help, and parser flag definitions synchronized", () => {
    const globalOptions = renderGlobalOptionsHelp();
    for (const def of FLAG_REGISTRY) {
      if (def.scope === "legacy-passthrough") continue;
      const label = formatFlagLabel(def, true);
      assert.ok(
        globalOptions.includes(label),
        `global help missing flag label ${label} from FLAG_REGISTRY`,
      );
    }

    for (const [cmdName, def] of Object.entries(COMMAND_REGISTRY)) {
      const help = getCommandHelp(cmdName)!;
      assert.ok(help, `missing help for ${cmdName}`);
      const allowed = getAllowedFlagTokensForCommand(cmdName)!;
      assert.ok(allowed, `missing allowed flags for ${cmdName}`);

      for (const opt of def.options ?? []) {
        const flagName = typeof opt === "string"
          ? opt
          : "flag" in opt
            ? opt.flag
            : null;
        if (!flagName) continue;
        const flagDef = FLAG_BY_NAME[flagName];
        assert.ok(flagDef, `unknown flag ${flagName} in COMMAND_REGISTRY.${cmdName}`);
        assert.ok(help.includes(flagDef.name), `${cmdName} --help should include ${flagDef.name}`);
        assert.ok(allowed.has(flagDef.name), `allowed set for ${cmdName} should include ${flagDef.name}`);

        // Verify parseArgs accepts the flag on this command with a valid sample value.
        const sampleArgs = flagDef.type === "boolean"
          ? [cmdName, flagDef.name]
          : [cmdName, flagDef.name, flagDef.type === "int" ? "5" : "sample"];
        assert.doesNotThrow(
          () => parseArgs(["node", "bb-browser", ...sampleArgs]),
          `parseArgs should accept ${sampleArgs.join(" ")}`,
        );
      }
    }
  });
});
