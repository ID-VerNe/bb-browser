/**
 * #356: `eval --file <path>` / `--stdin` / positional `-` script sources.
 *
 * The CLI reads the script locally (UTF-8, BOM stripped) and still sends the
 * existing `method: "eval"` request. Conflicting sources, missing/unreadable
 * files, TTY stdin, empty input, and oversized input fail before the daemon
 * is ensured.
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Request, Response } from "@bb-browser/shared";
import { parseArgs } from "../parse-args.js";
import {
  assertEvalRequestBodyWithinLimit,
  evalCommand,
  MAX_EVAL_SCRIPT_BYTES,
  readStdinBuffer,
  resolveEvalScript,
} from "../commands/eval.js";
import { CliUsageError } from "../cli-errors.js";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "bb-eval-source-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function parseEval(...tokens: string[]) {
  return parseArgs(["node", "bb-browser", "eval", ...tokens]);
}

/** A multi-line script with `$()`, `!`, both quote styles and template literals. */
const COMPLEX_SCRIPT = [
  'const dq = "double";',
  "const sq = 'single';",
  "function a$(a){ return `${a}!`; }",
  "if (!ov) throw new Error('bang');",
  "a$(1);",
].join("\r\n");

describe("resolveEvalScript file source (#356)", () => {
  it("reads a UTF-8 file verbatim (newlines, quotes, $, !) and strips BOM", async () => {
    const dir = tempDir();
    const path = join(dir, "inspect.js");
    writeFileSync(path, "\uFEFF" + COMPLEX_SCRIPT, "utf8");

    const result = await resolveEvalScript(parseEval("--file", path));
    assert.equal(result?.source, "file");
    assert.equal(result?.script, COMPLEX_SCRIPT);
  });

  it("rejects an empty or whitespace-only file", async () => {
    const dir = tempDir();
    const empty = join(dir, "empty.js");
    writeFileSync(empty, "", "utf8");
    await assert.rejects(
      () => resolveEvalScript(parseEval("--file", empty)),
      (error: unknown) =>
        error instanceof CliUsageError && /为空/.test(error.message),
    );

    const whitespace = join(dir, "ws.js");
    writeFileSync(whitespace, "  \n\t \r\n", "utf8");
    await assert.rejects(
      () => resolveEvalScript(parseEval("--file", whitespace)),
      /为空/,
    );
  });

  it("reports a missing file with its path", async () => {
    const missing = join(tempDir(), "does-not-exist.js");
    await assert.rejects(
      () => resolveEvalScript(parseEval("--file", missing)),
      (error: unknown) =>
        error instanceof CliUsageError &&
        /不存在/.test(error.message) &&
        error.message.includes(missing),
    );
  });

  it("rejects a directory path", async () => {
    const dir = tempDir();
    await assert.rejects(
      () => resolveEvalScript(parseEval("--file", dir)),
      /目录/,
    );
  });

  it("maps EACCES/EPERM stat and read errors to a readable message", async () => {
    const denied = new Error("permission denied");
    (denied as NodeJS.ErrnoException).code = "EACCES";

    await assert.rejects(
      () =>
        resolveEvalScript(parseEval("--file", "x.js"), {
          stat: async () => {
            throw denied;
          },
        }),
      /无法读取/,
    );

    await assert.rejects(
      () =>
        resolveEvalScript(parseEval("--file", "x.js"), {
          stat: async () => ({ isDirectory: () => false, size: 10 }),
          readFile: async () => {
            throw denied;
          },
        }),
      /无法读取/,
    );
  });

  it("maps other IO errors with the original reason", async () => {
    const io = new Error("disk boom");
    (io as NodeJS.ErrnoException).code = "EIO";
    await assert.rejects(
      () =>
        resolveEvalScript(parseEval("--file", "x.js"), {
          stat: async () => {
            throw io;
          },
        }),
      /读取脚本文件失败.*disk boom/,
    );
  });

  it("fails fast on an oversized file via stat size", async () => {
    await assert.rejects(
      () =>
        resolveEvalScript(parseEval("--file", "big.js"), {
          maxBytes: 10,
          stat: async () => ({ isDirectory: () => false, size: 11 }),
        }),
      /过大/,
    );
  });
});

describe("resolveEvalScript stdin source (#356)", () => {
  it("reads --stdin and positional `-` from the injected stdin", async () => {
    const deps = { readStdin: async () => Buffer.from(COMPLEX_SCRIPT, "utf8") };

    const viaFlag = await resolveEvalScript(parseEval("--stdin"), deps);
    assert.equal(viaFlag?.source, "stdin");
    assert.equal(viaFlag?.script, COMPLEX_SCRIPT);

    const viaDash = await resolveEvalScript(parseEval("-"), deps);
    assert.equal(viaDash?.source, "stdin");
    assert.equal(viaDash?.script, COMPLEX_SCRIPT);
  });

  it("rejects empty stdin", async () => {
    await assert.rejects(
      () =>
        resolveEvalScript(parseEval("--stdin"), {
          readStdin: async () => Buffer.alloc(0),
        }),
      /标准输入为空/,
    );
  });

  it("does not block on a TTY stdin and gives a pipe hint", async () => {
    let readCalled = false;
    await assert.rejects(
      () =>
        resolveEvalScript(parseEval("-"), {
          isStdinTTY: true,
          readStdin: async () => {
            readCalled = true;
            return Buffer.alloc(0);
          },
        }),
      /TTY/,
    );
    assert.equal(readCalled, false);
  });

  it("enforces the byte cap while streaming stdin", async () => {
    async function* chunks() {
      yield Buffer.alloc(5);
      yield Buffer.alloc(5);
    }
    await assert.rejects(
      () => readStdinBuffer(8, chunks() as unknown as NodeJS.ReadableStream),
      /过大/,
    );
  });
});

describe("resolveEvalScript source conflicts (#356)", () => {
  it("errors when more than one source is given", async () => {
    const cases: Array<[string[], RegExp]> = [
      [["--file", "a.js", "--stdin"], /不能同时使用 --file 与 --stdin/],
      [["--file", "a.js", "1+1"], /不能同时使用 --file 与位置参数/],
      [["--stdin", "1+1"], /不能同时使用 --stdin/],
      [["-", "--stdin"], /不能同时使用 --stdin/],
    ];
    for (const [tokens, pattern] of cases) {
      await assert.rejects(
        () => resolveEvalScript(parseEval(...tokens)),
        (error: unknown) =>
          error instanceof CliUsageError && pattern.test(error.message),
        tokens.join(" "),
      );
    }
  });

  it("reports the conflict in English when locale=en", async () => {
    await assert.rejects(
      () =>
        resolveEvalScript(parseEval("--file", "a.js", "--stdin"), {
          locale: "en",
        }),
      /Cannot combine --file with --stdin/,
    );
  });

  it("returns undefined when no source is provided and passes inline through", async () => {
    assert.equal(await resolveEvalScript(parseEval()), undefined);

    const inline = await resolveEvalScript(parseEval("1+1"));
    assert.deepEqual(inline, { script: "1+1", source: "inline" });
  });
});

describe("evalCommand request construction with a resolved file script (#356)", () => {
  it("forwards file content together with --args/--scoped and does not ensure on bad input", async () => {
    const dir = tempDir();
    const path = join(dir, "inspect.js");
    writeFileSync(path, COMPLEX_SCRIPT, "utf8");

    const resolved = await resolveEvalScript(parseEval("--file", path));
    assert.ok(resolved);

    const requests: Request[] = [];
    const send = async (request: Request): Promise<Response> => {
      requests.push(request);
      return { result: { result: 7 } };
    };
    const realLog = console.log;
    console.log = () => {};
    try {
      await evalCommand(resolved!.script, {
        tabId: "t1",
        args: '{"x":7}',
        scoped: true,
        send,
        ensure: async () => {},
      });
    } finally {
      console.log = realLog;
    }

    assert.equal(requests[0]?.method, "eval");
    assert.equal(requests[0]?.script, COMPLEX_SCRIPT);
    assert.deepEqual(requests[0]?.args, { x: 7 });
    assert.equal(requests[0]?.scoped, true);
    assert.equal(requests[0]?.tabId, "t1");
  });

  it("does not ensure the daemon when the serialized request exceeds the body limit", async () => {
    let ensured = false;
    const huge = "x".repeat(MAX_EVAL_SCRIPT_BYTES + 1024);
    await assert.rejects(
      evalCommand(huge, {
        tabId: "t1",
        send: async () => ({ result: {} }),
        ensure: async () => {
          ensured = true;
        },
      }),
      /1 MiB/,
    );
    assert.equal(ensured, false);
  });

  it("assertEvalRequestBodyWithinLimit accepts a normal body and rejects an oversized one", () => {
    assert.doesNotThrow(() =>
      assertEvalRequestBodyWithinLimit({ method: "eval", script: "1+1" }),
    );
    assert.throws(
      () =>
        assertEvalRequestBodyWithinLimit({
          method: "eval",
          script: "x".repeat(MAX_EVAL_SCRIPT_BYTES + 1),
        }),
      /1 MiB/,
    );
  });
});
