/**
 * CLI 全局参数解析（纯函数，可单测）。
 *
 * #158：旧实现用 skipNext + `args.indexOf(arg)`，并且把任何以 `-` 开头的 token
 * 当成未知 flag 丢弃（site 除外），导致：
 *   - `scroll down -100` 的 `-100` 被吞掉，静默按默认 300px 执行；
 *   - `fill @e -hello` / `type @e -foo` / `eval "-1+2"` 丢值；
 *   - `fill @e --json` 的值被当成全局 --json（可用 `--` 终止符规避）；
 *   - `--tab=<id>` / `--timeout=<ms>` / `--flag=value` 不支持；
 *   - `--full=true|false` 被忽略。
 *
 * 现在的规则：
 * 1. 已知带值 flag 无条件消费下一个 token 作为值（即使它以 `-` 开头）；支持
 *    `--flag=value`；重复出现时最后一个生效。缺少值（flag 在末尾）时不赋值，
 *    保持原有行为。
 * 2. 已知布尔 flag 支持 `--flag=true|false`，其他值抛错（main 会捕获并报错）。
 * 3. `--` 之后的 token 全部按位置参数原样处理。
 * 4. 未知 `-...` token：site 命令透传给 adapter；其它命令作为位置参数保留
 *    （由具体命令校验，如 scroll 的负数校验），且不参与 command 识别。
 */

import { normalizeCommand } from "./command-alias.js";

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
    rawEnvelope?: boolean;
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
    /** Overlay numbered labels on interactive elements (screenshot). */
    annotate?: boolean;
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
    /** Global named session (`--session <name>`). */
    session?: string;
    /** Isolated browser context name for `tab new --isolated-context <name>`. */
    isolatedContext?: string;
    /** Daemon containment flags (also accepted on CLI for passthrough/help). */
    allowedDomains?: string;
    contentBoundaries?: boolean;
    /** Auth vault flags (`auth save` / `auth login`). */
    url?: string;
    username?: string;
    password?: string;
    usernameSelector?: string;
    passwordSelector?: string;
    submitSelector?: string;
    noSubmit?: boolean;
    /** Repeatable --header "Name: Value" values (network route). */
    headers?: string[];
    /** --resource-type <type> filter (network route / unroute). */
    resourceType?: string;
    /** --screenshots capture per-action viewport screenshots (trace start). */
    screenshots?: boolean;
    /** --snapshots capture per-action accessibility snapshots (trace start). */
    snapshots?: boolean;
    /** --cursor draw a synthetic cursor overlay during video recording (record start). */
    cursor?: boolean;
    /** batch: read commands from stdin (JSONL or one command per line). */
    stdin?: boolean;
    /** batch: continue executing remaining steps after a step fails. */
    continueOnError?: boolean;
    /** Bypass pre-dispatch actionability checks (click, fill, type). */
    force?: boolean;
    /** Launch native stdio MCP server when no other command is given. */
    mcp?: boolean;
    /** Comma-separated command groups to expose in MCP mode (e.g. navigate,observe,interact,site). */
    group?: string;
    /** read: output heading tree outline only. */
    outline?: boolean;
    /** read: return unprocessed Markdown or HTML text. */
    raw?: boolean;
    /** read: discover nearest-ancestor llms.txt ("index") or llms-full.txt ("full"). */
    llms?: string;
    /** read: fail cleanly if Markdown cannot be obtained directly. */
    requireMd?: boolean;
  };
}

interface ValueFlagSpec {
  field: string;
  parse?: (raw: string) => number;
  /** --jq implies --json output. */
  alsoJson?: boolean;
  /** Collect all occurrences into an array instead of overwriting. */
  repeatable?: boolean;
}

interface BooleanFlagSpec {
  field: string;
}

const toInt = (raw: string): number => parseInt(raw, 10);

/** Strict 0-based selector index parser for --nth (#182). */
function parseNonNegativeIndex(raw: string): number {
  const value = Number(raw);
  if (raw.trim() === "" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`--nth must be a non-negative integer, got ${JSON.stringify(raw)}`);
  }
  return value;
}

/** 带值 flag 表：token → 字段映射（保留既有映射）。 */
const VALUE_FLAGS: Record<string, ValueFlagSpec> = {
  "--jq": { field: "jq", alsoJson: true },
  "--port": { field: "port", parse: toInt },
  "--cdp-host": { field: "cdpHost" },
  "--depth": { field: "depth", parse: toInt },
  "-d": { field: "depth", parse: toInt },
  "--selector": { field: "selector" },
  "-s": { field: "selector" },
  "--days": { field: "days", parse: toInt },
  "--id": { field: "id" },
  "--tab": { field: "tab" },
  "--domain": { field: "domain" },
  "--wait-for": { field: "waitFor" },
  "--timeout": { field: "timeoutRaw" },
  "--nth": { field: "nth", parse: parseNonNegativeIndex },
  "--args": { field: "args" },
  "--since": { field: "since" },
  "--method": { field: "method" },
  "--status": { field: "status" },
  "--type": { field: "type" },
  "--filter": { field: "filter" },
  "--limit": { field: "limit", parse: toInt },
  "--request-id": { field: "request-id" },
  "--body": { field: "body" },
  "--session": { field: "session" },
  "--isolated-context": { field: "isolatedContext" },
  "--allowed-domains": { field: "allowedDomains" },
  "--url": { field: "url" },
  "--username": { field: "username" },
  "--password": { field: "password" },
  "--username-selector": { field: "usernameSelector" },
  "--password-selector": { field: "passwordSelector" },
  "--submit-selector": { field: "submitSelector" },
  "--header": { field: "headers", repeatable: true },
  "--resource-type": { field: "resourceType" },
  "--group": { field: "group" },
  "--llms": { field: "llms" },
};

/** 布尔 flag 表：token → 字段映射。 */
const BOOLEAN_FLAGS: Record<string, BooleanFlagSpec> = {
  "--json": { field: "json" },
  "--raw-envelope": { field: "rawEnvelope" },
  "--openclaw": { field: "openclaw" },
  "--help": { field: "help" },
  "-h": { field: "help" },
  "--version": { field: "version" },
  "-v": { field: "version" },
  "--no-auto-update": { field: "noAutoUpdate" },
  "--interactive": { field: "interactive" },
  "-i": { field: "interactive" },
  "--compact": { field: "compact" },
  "-c": { field: "compact" },
  "--full": { field: "full" },
  "--annotate": { field: "annotate" },
  "--scoped": { field: "scoped" },
  "--wait-network-idle": { field: "waitNetworkIdle" },
  "--exclude-static": { field: "excludeStatic" },
  "--abort": { field: "abort" },
  "--with-body": { field: "withBody" },
  "--clear": { field: "clear" },
  "--content-boundaries": { field: "contentBoundaries" },
  "--no-submit": { field: "noSubmit" },
  "--screenshots": { field: "screenshots" },
  "--snapshots": { field: "snapshots" },
  "--cursor": { field: "cursor" },
  "--stdin": { field: "stdin" },
  "--continue-on-error": { field: "continueOnError" },
  "--force": { field: "force" },
  "--mcp": { field: "mcp" },
  "--outline": { field: "outline" },
  "--raw": { field: "raw" },
  "--require-md": { field: "requireMd" },
};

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

      if (Object.hasOwn(BOOLEAN_FLAGS, name)) {
        const spec = BOOLEAN_FLAGS[name];
        if (inline === undefined) {
          flags[spec.field] = true;
        } else if (inline === "true" || inline === "false") {
          flags[spec.field] = inline === "true";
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

      if (Object.hasOwn(VALUE_FLAGS, name)) {
        const spec = VALUE_FLAGS[name];
        let raw: string | undefined;
        if (inline !== undefined) {
          raw = inline;
        } else if (i + 1 < args.length) {
          // Consume the very next token unconditionally, even if it starts
          // with `-` (e.g. `--timeout -1`, `--wait-for -x`).
          raw = args[++i];
        }
        if (raw !== undefined) {
          const parsedVal = spec.parse ? spec.parse(raw) : raw;
          if (spec.repeatable) {
            const existing = flags[spec.field];
            if (Array.isArray(existing)) {
              existing.push(parsedVal);
            } else {
              flags[spec.field] = [parsedVal];
            }
          } else {
            flags[spec.field] = parsedVal;
          }
          if (spec.alsoJson) flags.json = true;
        }
        // Missing value (flag at end of argv): leave the field unset, matching
        // the previous parser instead of throwing.
        continue;
      }

      // Unknown `-...` token: `site` passes adapter flags through via args;
      // other commands also keep it as a positional arg (negative numbers,
      // `-hello`, ...) so the command itself can validate it. Never treat it
      // as the command token.
      result.args.push(arg);
      continue;
    }

    pushPositional(arg, i);
  }

  return result;
}
