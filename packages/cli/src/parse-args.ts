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
import { BOOLEAN_FLAGS, VALUE_FLAGS } from "./command-registry.js";

export interface ParsedArgs {
  command: string | null;
  /** Absolute index in process.argv of the token that became `command`. */
  commandIndex?: number;
  args: string[];
  /**
   * Raw string tokens consumed by value flags, keyed by the parsed field name.
   * Unlike `flags`, these are never converted (e.g. `--limit 1.5` keeps
   * `"1.5"` instead of the parseInt-truncated number `1`), so commands can
   * enforce strict parsing and preserve the original input in errors.
   * Last occurrence wins for non-repeatable flags.
   */
  rawValues?: Record<string, string>;
  /**
   * Field names explicitly provided on the CLI (including `--flag=false`),
   * used to distinguish explicit CLI overrides from default boolean values.
   */
  explicitFlags?: Set<string>;
  flags: {
    json: boolean;
    /** Explicit config file path (`--config <path>` / `--config=<path>`). */
    config?: string;
    /** Write to project `./bb-browser.json` (`bb-browser config set/unset --project`). */
    project?: boolean;
    help: boolean;
    version: boolean;
    interactive: boolean;
    compact: boolean;
    /** Compare the snapshot with the tab's latest compatible baseline. */
    diff?: boolean;
    depth?: number;
    selector?: string;
    tab?: string;
    days?: number;
    jq?: string;
    rawEnvelope?: boolean;
    port?: number;
    cdpHost?: string;
    /** Remote/cloud CDP URL (`--cdp-url`, http/https/ws/wss). */
    cdpUrl?: string;
    /** Custom HTTP/WebSocket headers for remote CDP (`--cdp-headers`). */
    cdpHeaders?: string;
    /** Launch managed Chrome in headless mode (`--headless`). */
    headless?: boolean;
    /** Proxy server URL for managed Chrome (`--proxy`). */
    proxy?: string;
    /** Proxy bypass list for managed Chrome (`--proxy-bypass`). */
    proxyBypass?: string;
    /** Custom Chrome/Chromium executable path (`--executable-path`). */
    executablePath?: string;
    /** Global Chromium profile name or custom persistent directory (`--profile`). */
    profile?: string;
    since?: string;
    domain?: string;
    id?: string;
    /** Boolean JS expression polled before pressing / taking a screenshot. */
    waitFor?: string;
    /** `wait` selector target state: visible|hidden|attached|detached. */
    state?: string;
    /** `wait --text`: visible body text substring. */
    text?: string;
    /** `wait --load`: document load state (load|domcontentloaded|networkidle). */
    load?: string;
    /** `wait --fn`: boolean JS expression polled until truthy. */
    fn?: string;
    /** Raw --timeout value; parsed once, before any daemon work (#42). */
    timeoutRaw?: string;
    /** Capture the full scrollable page (screenshot). */
    full?: boolean;
    /** Overlay numbered labels on interactive elements (screenshot). */
    annotate?: boolean;
    /** Wait for network idle before taking a screenshot. */
    waitNetworkIdle?: boolean;
    /** 0-based index among selector matches (upload, #182; find/action). */
    nth?: number;
    /** find: accessible-name filter for role locators. */
    name?: string;
    /** find: exact text/name match (default case-insensitive substring). */
    exact?: boolean;
    args?: string;
    /** eval: read the JavaScript source from a UTF-8 file (#356). */
    file?: string;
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
    /** Mouse button for dblclick/drag/mouse (left|right|middle). */
    button?: string;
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
    /** skills install: target agent set (agents|claude|all). */
    target?: string;
    /** skills install: custom skills parent directory. */
    dir?: string;
    /** skills get: reference file under references/. */
    ref?: string;
    /** skills install: install into the user home directory. */
    global?: boolean;
    /** resize/emulate: device scale factor / DPR (positive number). */
    scale?: number;
    /** emulate: named device preset. */
    device?: string;
    /** emulate: prefers-color-scheme override. */
    colorScheme?: string;
    /** emulate: prefers-reduced-motion override. */
    reducedMotion?: string;
    /** emulate: CSS media type (screen/print). */
    media?: string;
    /** resize/emulate: mobile viewport/touch emulation. */
    mobile?: boolean;
    /** emulate: clear all active overrides. */
    reset?: boolean;
    /** screenshot: image format (png/jpeg/webp). */
    format?: string;
    /** screenshot: JPEG/WebP quality 0-100. */
    quality?: number;
    /** pdf: landscape orientation. */
    landscape?: boolean;
    /** pdf: print background graphics. */
    printBackground?: boolean;
    /** pdf: print header/footer. */
    headerFooter?: boolean;
    /** pdf: prefer the page's CSS @page size. */
    preferCssPageSize?: boolean;
    /** pdf: paper width in inches. */
    paperWidth?: number;
    /** pdf: paper height in inches. */
    paperHeight?: number;
    /** pdf: top margin in inches. */
    marginTop?: number;
    /** pdf: bottom margin in inches. */
    marginBottom?: number;
    /** pdf: left margin in inches. */
    marginLeft?: number;
    /** pdf: right margin in inches. */
    marginRight?: number;
    /** pdf: page ranges, e.g. "1-3,5". */
    pageRanges?: string;
    /** cookies: cookie path (distinct from positional snapshot/download paths). */
    cookiePath?: string;
    /** cookies: Unix expiry seconds. */
    expires?: number;
    /** cookies: SameSite policy. */
    sameSite?: string;
    /** storage: target origin. State snapshots use the active tab origin. */
    origin?: string;
    /** cookies: Secure attribute. */
    secure?: boolean;
    /** cookies: HttpOnly attribute. */
    httpOnly?: boolean;
    /** cookies clear: operate on the whole browser context. */
    all?: boolean;
  };
}

// Flag specs, value/boolean maps, and strict integer parsers are declared in
// `command-registry.ts` (single source shared with help/validation). The
// parsing loop below preserves the historical #158 behavior.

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
    rawValues: {},
    explicitFlags: new Set<string>(),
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
          result.explicitFlags!.add(spec.field);
        } else if (inline === "true" || inline === "false") {
          flags[spec.field] = inline === "true";
          result.explicitFlags!.add(spec.field);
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
          // Preserve the original token for strict per-command validation;
          // the converted value lives in `flags` (e.g. number for `--limit`).
          result.rawValues![spec.field] = raw;
          result.explicitFlags!.add(spec.field);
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
          if (spec.alsoJson) {
            flags.json = true;
            result.explicitFlags!.add("json");
          }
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
