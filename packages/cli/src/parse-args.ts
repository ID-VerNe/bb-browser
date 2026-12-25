/**
 * CLI 全局参数解析（纯函数，可单测）。
 *
 * 所有 flag 与命令支持关系统一来自 `command-registry.ts`：
 * 1. 已知带值 flag 无条件消费下一个 token 作为值（即使它以 `-` 开头）；支持
 *    `--flag=value`；重复出现时最后一个生效；缺少值（flag 在末尾）直接报错。
 * 2. 整型 flag（--port/--cdp-port/--depth/-d/--days/--limit/--nth）使用严格
 *    整数校验，拒绝 NaN、小数、尾随字符、科学计数法与越界值。
 * 3. 已知布尔 flag 支持 `--flag=true|false`，其他值抛错（site passthrough 除外）。
 * 4. `--` 之后的 token 全部按位置参数原样处理。
 * 5. 未知 `--...` flag 与不属于当前命令的已知 flag 直接报错；`site` 与 `daemon`
 *    透传模式保留原始参数；单个短横线 token（如 `-100`、`-hello`）保留为位置参数。
 */

import { normalizeCommand } from "./command-alias.js";
import {
  FLAG_BY_TOKEN,
  PASSTHROUGH_COMMANDS,
  getAllowedFlagTokensForCommand,
  parseStrictInt,
  type FlagDef,
} from "./command-registry.js";

export interface ParsedArgs {
  command: string | null;
  /** Absolute index in process.argv of the token that became `command`. */
  commandIndex?: number;
  args: string[];
  flags: {
    json: boolean;
    help: boolean;
    version: boolean;
    interactive: boolean;
    compact: boolean;
    depth?: number;
    selector?: string;
    tab?: string;
    days?: number;
    jq?: string;
    openclaw?: boolean;
    port?: number;
    cdpHost?: string;
    since?: string;
    domain?: string;
    id?: string;
    /** Boolean JS expression polled before pressing / taking a screenshot. */
    waitFor?: string;
    /** Raw --timeout value; parsed once, before any daemon work (#42). */
    timeoutRaw?: string;
    /** Capture the full scrollable page (screenshot). */
    full?: boolean;
    /** Wait for network idle before taking a screenshot. */
    waitNetworkIdle?: boolean;
    /** 0-based index among selector matches (upload, #182). */
    nth?: number;
    args?: string;
    /** eval: run in an isolated function scope so top-level declarations do not persist (#181). */
    scoped?: boolean;
    /** --no-auto-update: disable background self-update for this invocation. */
    noAutoUpdate?: boolean;
    method?: string;
    status?: string;
    body?: string;
    type?: string;
    filter?: string;
    limit?: number;
    /** Key keeps the historical `request-id` spelling on the flags object. */
    "request-id"?: string;
    excludeStatic?: boolean;
    abort?: boolean;
    withBody?: boolean;
    clear?: boolean;
  };
}

const SITE_ALLOWED_FLAGS = getAllowedFlagTokensForCommand("site")!;

/**
 * Parse process.argv-style argv. `commandIndex` stays an absolute index into
 * the original argv so raw passthrough (`daemon`, `site`) can slice after the
 * actual command token even when global flags precede it.
 */
export function parseArgs(argv: string[]): ParsedArgs {
  const args = argv.slice(2);

  const result: ParsedArgs = {
    command: null,
    args: [],
    flags: {
      json: false,
      help: false,
      version: false,
      interactive: false,
      compact: false,
    },
  };
  const flags = result.flags as unknown as Record<string, unknown>;
  const seenFlags: Array<{ token: string; def: FlagDef }> = [];
  const unknownLongFlags: string[] = [];

  const pushPositional = (token: string, index: number): void => {
    if (result.command === null) {
      result.command = normalizeCommand(token);
      result.commandIndex = index + 2;
    } else {
      result.args.push(token);
    }
  };

  let endOfOptions = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (endOfOptions) {
      pushPositional(arg, i);
      continue;
    }

    if (arg === "--") {
      endOfOptions = true;
      continue;
    }

    if (arg.startsWith("-") && arg !== "-") {
      const eq = arg.indexOf("=");
      const name = eq === -1 ? arg : arg.slice(0, eq);
      const inline = eq === -1 ? undefined : arg.slice(eq + 1);

      const def = Object.hasOwn(FLAG_BY_TOKEN, name) ? FLAG_BY_TOKEN[name] : undefined;

      if (def && def.type === "boolean") {
        if (inline === undefined) {
          flags[def.field] = true;
          seenFlags.push({ token: name, def });
        } else if (inline === "true" || inline === "false") {
          flags[def.field] = inline === "true";
          seenFlags.push({ token: name, def });
        } else if (result.command === "site") {
          // site 把 adapter 自定义参数（含 --flag=value 形式）原样透传；不要在
          // 这里替 adapter 校验同名布尔选项。
          result.args.push(arg);
        } else {
          throw new Error(
            `Invalid boolean value for ${name}: ${JSON.stringify(inline)} (expected true or false)`,
          );
        }
        continue;
      }

      if (def) {
        let raw: string;
        if (inline !== undefined) {
          raw = inline;
        } else if (i + 1 < args.length) {
          // Consume the very next token unconditionally, even if it starts
          // with `-` (e.g. `--timeout -1`, `--wait-for -x`).
          raw = args[++i];
        } else {
          throw new Error(`Missing value for ${name}`);
        }

        if (def.type === "int") {
          try {
            flags[def.field] = parseStrictInt(raw, name, def.intRange!);
          } catch (error) {
            if (result.command === "site" && !SITE_ALLOWED_FLAGS.has(name)) {
              // On `site`, foreign numeric flags (e.g. an adapter's own `--limit all`)
              // are passed through verbatim instead of failing CLI validation.
              if (inline !== undefined) {
                result.args.push(arg);
              } else {
                result.args.push(name, raw);
              }
              continue;
            }
            throw error;
          }
        } else {
          flags[def.field] = raw;
        }
        if (def.alsoJson) flags.json = true;
        seenFlags.push({ token: name, def });
        continue;
      }

      // Unknown `-...` token:
      // - `site` and `daemon` pass unknown flags through via args / raw argv.
      // - Non-passthrough commands reject unknown `--...` flags after the loop,
      //   while keeping single-dash tokens (negative numbers `-100`, `-hello`)
      //   as positional args for command-level validation.
      if (name.startsWith("--")) {
        unknownLongFlags.push(name);
      }
      result.args.push(arg);
      continue;
    }

    pushPositional(arg, i);
  }

  const isPassthrough = result.command !== null && PASSTHROUGH_COMMANDS.has(result.command);

  if (!isPassthrough) {
    if (unknownLongFlags.length > 0) {
      throw new Error(`Unknown flag: ${unknownLongFlags[0]}`);
    }

    if (result.command !== null) {
      const allowed = getAllowedFlagTokensForCommand(result.command);
      if (allowed !== null) {
        for (const { token, def } of seenFlags) {
          if (!allowed.has(token)) {
            if (def.name === "--jq") {
              throw new Error(`--jq 仅支持 site 命令（当前命令: ${result.command}）`);
            }
            throw new Error(`Flag ${token} is not supported by command "${result.command}"`);
          }
        }
      }
    } else if (!result.flags.help && !result.flags.version) {
      for (const { token, def } of seenFlags) {
        if (def.scope !== "global") {
          throw new Error(`Flag ${token} requires a command`);
        }
      }
    }
  }

  return result;
}
