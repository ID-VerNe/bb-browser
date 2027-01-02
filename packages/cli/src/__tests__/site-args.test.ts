/**
 * site adapter 参数解析测试
 *
 * 回归背景：CLI 的全局 parseArgs 会丢弃未识别的 `--flag`（`--status` / `--id` / `--type`
 * / `--limit` / `--filter` / `--since` / `--tab` / `--jq` 等还会连值一起丢），
 * 结果是 adapter 收到错误的参数、甚至静默返回全量数据。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { CliUsageError } from "../cli-errors.js";
import { parseFlagPairs, parseSiteArgs, sliceAfter } from "../site-args.js";

const ARGS = {
  status: { required: false, description: "任务状态" },
  bizId: { required: false, description: "业务 ID" },
  size: { required: false, description: "每页条数" },
};

test("位置参数按声明顺序填充", () => {
  assert.deepEqual(parseSiteArgs(["FAIL", "biz_1", "20"], ARGS), {
    status: "FAIL",
    bizId: "biz_1",
    size: "20",
  });
});

test("adapter 自己的 --flag 能被解析（回归：之前会被全局 parseArgs 吞掉）", () => {
  assert.deepEqual(parseSiteArgs(["--status", "FAIL", "--size", "20"], ARGS), {
    status: "FAIL",
    size: "20",
  });
});

test("位置参数 + --flag 混用", () => {
  assert.deepEqual(parseSiteArgs(["FAIL", "--size", "20"], ARGS), {
    status: "FAIL",
    size: "20",
  });
});

test("--flag 的值不会漏进位置参数（之前会挤占下一个字段）", () => {
  assert.deepEqual(parseSiteArgs(["biz_1", "--status", "FAIL"], ARGS), {
    bizId: "biz_1",
    status: "FAIL",
  });
});

test("CLI 全局 flag 及其值被跳过，不污染位置参数", () => {
  assert.deepEqual(
    parseSiteArgs(["--jq", ".items[].taskId", "FAIL", "--tab", "0a8d"], ARGS),
    { status: "FAIL" }
  );
});

test("adapter 自己声明的 flag 优先于同名全局 flag", () => {
  assert.deepEqual(parseSiteArgs(["--status", "FAIL"], ARGS), { status: "FAIL" });
});

test("已知短布尔 flag 被跳过，未知长/短 flag 报 CliUsageError 并提示有效参数", () => {
  // -i is a known global short boolean flag
  assert.deepEqual(parseSiteArgs(["-i", "FAIL"], ARGS), { status: "FAIL" });

  assert.throws(
    () => parseSiteArgs(["--unknown", "FAIL"], ARGS, "demo/tasks"),
    (err: unknown) =>
      err instanceof CliUsageError
      && /--unknown/.test(err.message)
      && /--status/.test(err.message)
      && /bb-browser site info demo\/tasks/.test(err.usage ?? ""),
  );

  assert.throws(
    () => parseSiteArgs(["-z", "FAIL"], ARGS, "demo/tasks"),
    (err: unknown) => err instanceof CliUsageError && /-z/.test(err.message),
  );
});

test("未知 --flag 不再静默把后续 token 当成位置参数", () => {
  assert.throws(
    () => parseSiteArgs(["--nope", "FAIL"], ARGS),
    CliUsageError,
  );
});

test("-- 之后的 - 开头 token 作为位置参数透传", () => {
  assert.deepEqual(parseSiteArgs(["--", "--literal", "-x"], ARGS), {
    status: "--literal",
    bizId: "-x",
  });
});

test("派生的 CLI 全局 value/boolean flag（如 --session / --timeout / --raw-envelope）被跳过", () => {
  assert.deepEqual(
    parseSiteArgs(["--session", "work", "--timeout", "15000", "--raw-envelope", "FAIL"], ARGS),
    { status: "FAIL" },
  );
});

test("超出声明数量的位置参数抛 CliUsageError", () => {
  assert.throws(
    () => parseSiteArgs(["a", "b", "c", "d"], ARGS, "demo/tasks"),
    (err: unknown) =>
      err instanceof CliUsageError
      && /Too many positional arguments/.test(err.message)
      && /"d"/.test(err.message)
      && /--status/.test(err.message),
  );
  // Also when named flags already filled some slots
  assert.throws(
    () => parseSiteArgs(["--status", "FAIL", "biz_1", "20", "extra"], ARGS, "demo/tasks"),
    (err: unknown) => err instanceof CliUsageError && /"extra"/.test(err.message),
  );
  // Also when adapter declares zero args
  assert.throws(
    () => parseSiteArgs(["unexpected"], {}, "demo/empty"),
    (err: unknown) => err instanceof CliUsageError && /Too many positional arguments/.test(err.message),
  );
});

test("缺值 adapter flag 与 legacy alias 抛 CliUsageError，允许负数与 --flag=value 语法", () => {
  const searchArgs = { query: { required: true }, count: { required: false }, offset: { required: false } };

  // Valueless flag followed by another flag
  assert.throws(
    () => parseSiteArgs(["--query", "--count", "5"], searchArgs, "twitter/search"),
    (err: unknown) =>
      err instanceof CliUsageError
      && /--query/.test(err.message)
      && /requires a value/.test(err.message),
  );

  // Valueless flag at end of argv
  assert.throws(
    () => parseSiteArgs(["--query"], searchArgs, "twitter/search"),
    (err: unknown) => err instanceof CliUsageError && /--query/.test(err.message),
  );

  // Valueless legacy alias followed by another flag or at end of argv
  assert.throws(
    () => parseSiteArgs(["--keyword", "--max", "5"], searchArgs, "twitter/search"),
    (err: unknown) => err instanceof CliUsageError && /--keyword/.test(err.message),
  );
  assert.throws(
    () => parseSiteArgs(["--keyword"], searchArgs, "twitter/search"),
    (err: unknown) => err instanceof CliUsageError && /--keyword/.test(err.message),
  );

  // Negative numbers are allowed as flag values
  assert.deepEqual(
    parseSiteArgs(["--query", "ai", "--offset", "-5"], searchArgs),
    { query: "ai", offset: "-5" },
  );
  assert.deepEqual(
    parseSiteArgs(["--query", "ai", "--offset", "-33.86"], searchArgs),
    { query: "ai", offset: "-33.86" },
  );

  // Explicit --flag=value allows dash-prefixed values and empty strings
  assert.deepEqual(
    parseSiteArgs(["--query=--literal", "--count="], searchArgs),
    { query: "--literal", count: "" },
  );
});

test("adapter 没有参数声明时不报错", () => {
  assert.deepEqual(parseSiteArgs(["--json"], {}), {});
});

// ---- parseFlagPairs（无 adapter meta 的兜底解析）----

test("parseFlagPairs 只认 --key value", () => {
  assert.deepEqual(parseFlagPairs(["--head", "user:branch", "positional"]), { head: "user:branch" });
});

// ---- sliceAfter ----

test("sliceAfter 取出 adapter 名之后的原始 token", () => {
  assert.deepEqual(
    sliceAfter(["site", "isagentos/tasks", "--status", "FAIL"], "isagentos/tasks"),
    ["--status", "FAIL"]
  );
});

test("sliceAfter 在找不到名字时返回 undefined（调用方回退到 parsed.args）", () => {
  assert.equal(sliceAfter(["site", "list"], "isagentos/tasks"), undefined);
  assert.equal(sliceAfter(undefined, "isagentos/tasks"), undefined);
});

// ---- 移植评审补充的回归用例（上游 #245 的三个漏洞）----

test("--id 是 CLI 全局 flag，它的值不能被当成位置参数", () => {
  // 回归：CLI_VALUE_FLAGS 漏了 id 时，`--id 42 FAIL` 会把 42 填给第一个位置参数。
  assert.deepEqual(parseSiteArgs(["--id", "42", "FAIL"], { status: {} }), { status: "FAIL" });
});

test("--flag=value 用内联值，不吞后面的 token", () => {
  // 回归：内联形式曾被当未知 flag 丢弃，导致下一个 token 顶进位置参数。
  assert.deepEqual(parseSiteArgs(["--status=FAIL", "x"], { status: {}, q: {} }), {
    status: "FAIL",
    q: "x",
  });
});

test("CLI 全局 flag 的内联形式也不会污染位置参数", () => {
  assert.deepEqual(parseSiteArgs(["--jq=.a", "hello"], { q: {} }), { q: "hello" });
});

test("原型链上的键不会被当成 adapter 参数（作为未知 flag 报错）", () => {
  // 回归：`flag in argDefs` 会让 --toString / --constructor 命中 Object.prototype。
  assert.throws(
    () => parseSiteArgs(["--toString", "x", "FAIL"], { status: {} }),
    CliUsageError,
  );
});

test("--cdp-host 是 CLI 全局 flag，它的值不能被当成位置参数（#83）", () => {
  // 回归：漏进 CLI_VALUE_FLAGS 时，`site xxx --cdp-host 10.0.0.5 FAIL`
  // 会把 10.0.0.5 填给第一个位置参数。
  assert.deepEqual(parseSiteArgs(["--cdp-host", "10.0.0.5", "FAIL"], { status: {} }), {
    status: "FAIL",
  });
});

test("legacy search/limit flags map to canonical query/count when declared in argDefs", () => {
  const searchArgs = { query: { required: true }, count: { required: false } };
  assert.deepEqual(parseSiteArgs(["--keyword", "AI", "--max", "5"], searchArgs), {
    query: "AI",
    count: "5",
  });
  assert.deepEqual(parseSiteArgs(["--q=agents", "--limit=10"], searchArgs), {
    query: "agents",
    count: "10",
  });
  // Canonical flag wins if both canonical and legacy are supplied
  assert.deepEqual(parseSiteArgs(["--query", "new", "--keyword", "old"], searchArgs), {
    query: "new",
  });
  // --raw-envelope is ignored without consuming positional args
  assert.deepEqual(parseSiteArgs(["--raw-envelope", "hello", "10"], searchArgs), {
    query: "hello",
    count: "10",
  });
});
