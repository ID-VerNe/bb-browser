/**
 * bb-browser CLI 入口
 */

import {
  BUILD_VERSION,
  hasManagedLaunchFlags,
  isLocalHost,
  parseCdpHeaders,
  parseCdpUrl,
  parseProxyConfig,
  resolveProfileSpec,
  resolveSessionName,
} from "@bb-browser/shared";
import { openCommand } from "./commands/open.js";
import { batchCommand } from "./commands/batch.js";
import { gotoCommand } from "./commands/goto.js";
import { snapshotCommand } from "./commands/snapshot.js";
import { clickCommand } from "./commands/click.js";
import { dblclickCommand } from "./commands/dblclick.js";
import { dragCommand } from "./commands/drag.js";
import { mouseCommand } from "./commands/mouse.js";
import { hoverCommand } from "./commands/hover.js";
import { fillCommand } from "./commands/fill.js";
import { typeCommand } from "./commands/type.js";
import { closeCommand } from "./commands/close.js";
import { getCommand, type GetAttribute } from "./commands/get.js";
import { readCommand } from "./commands/read.js";
import { findCommand } from "./commands/find.js";
import { screenshotCommand } from "./commands/screenshot.js";
import { pdfCommand } from "./commands/pdf.js";
import { pressCommand } from "./commands/press.js";
import { waitCommand } from "./commands/wait.js";
import { scrollCommand } from "./commands/scroll.js";
import { resizeCommand } from "./commands/resize.js";
import { emulateCommand } from "./commands/emulate.js";
import { backCommand, forwardCommand, reloadCommand } from "./commands/nav.js";
import { checkCommand, uncheckCommand } from "./commands/check.js";
import { selectCommand } from "./commands/select.js";
import { uploadCommand } from "./commands/upload.js";
import { downloadCommand } from "./commands/download.js";
import { clipboardCommand } from "./commands/clipboard.js";
import { evalCommand, resolveEvalScript } from "./commands/eval.js";
import { tabCommand } from "./commands/tab.js";
import { sessionCommand } from "./commands/session.js";
import { authCommand } from "./commands/auth.js";
import { frameCommand, frameListCommand, frameMainCommand } from "./commands/frame.js";
import { dialogCommand } from "./commands/dialog.js";
import { networkCommand } from "./commands/network.js";
import { consoleCommand } from "./commands/console.js";
import { errorsCommand } from "./commands/errors.js";
import { traceCommand } from "./commands/trace.js";
import { recordCommand } from "./commands/record.js";
import { cookiesCommand } from "./commands/cookies.js";
import { storageCommand } from "./commands/storage.js";
import { stateCommand } from "./commands/state.js";
import { sourceCommand as sourceCmd } from "./commands/source.js";
import { siteCommand } from "./commands/site.js";
import { configCommand } from "./commands/config.js";
import { mcpCommand } from "./commands/mcp.js";
import { skillsCommand } from "./commands/skills.js";
import { doctorCommand } from "./commands/doctor.js";
import { profilesCommand } from "./commands/profiles.js";
import { shutdownCommand, startCommand, statusCommand, resolveDaemonCli } from "./commands/daemon.js";
import {
  buildForegroundDaemonSpawnSpec,
  getDaemonPath,
  setDefaultLaunchOptions,
  setDefaultProfileOptions,
  setProtocolWarningSuppressed,
} from "./daemon-manager.js";
import { getCommandHelp } from "./command-help.js";
import { isTabRequired, isTabOrDomainCommand } from "./command-registry.js";
import { setDefaultSession } from "./client.js";
import { setCliJsonOutputMode } from "./result-warning.js";
import {
  checkForUpdate,
  runUpdateCheckWorker,
  UPDATE_CHECK_COMMAND,
  updateCheckFlags,
} from "./update-check.js";
import {
  AUTO_UPDATE_COMMAND,
  isAutoUpdateDisabled,
  maybeAutoUpdate,
  runAutoUpdateWorker,
} from "./auto-update.js";
import { resolveUpdateInterval } from "./settings.js";
import { parseTimeoutMs } from "./timeout.js";
import {
  CliUsageError,
  argvWantsJson,
  isJqSupportedCommand,
  renderCliErrorJson,
  reportCliUsageError,
  reportCommandFailure,
} from "./cli-errors.js";

import { parseArgs, type ParsedArgs } from "./parse-args.js";
import { getHelpText } from "./help-text.js";
import { getGuideText } from "./guide-text.js";
import { starGhHint } from "./usage-copy.js";
import { getCliLocale, resolveLocale } from "./i18n.js";

const VERSION = BUILD_VERSION;

// Commands requiring --tab are declared as `tab: "required"` in the command
// registry (see `isTabRequired` in command-registry.ts). `eval` uses a
// separate --tab|--domain check below; `auth login` validates its own tab.

/**
 * A validation failure that has already printed its own message. It unwinds
 * to main() without a hard process exit so a pending background refresh can
 * still finish; main() turns it into exit code 1.
 */
class CliExitError extends Error {}

async function main(): Promise<void> {
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(process.argv);
  } catch (error) {
    // Invalid flag values (e.g. `--full=maybe`) surface as a clean CLI error.
    // Parsing failed before `parsed` exists; fall back to scanning raw argv for
    // an explicit `--json` / `--jq` intent.
    const message = error instanceof Error ? error.message : String(error);
    if (argvWantsJson(process.argv)) {
      console.log(renderCliErrorJson(message));
    } else {
      const prefix = getCliLocale() === "en" ? "Error: " : "错误：";
      console.error(`${prefix}${message}`);
    }
    process.exitCode = 1;
    return;
  }

  // Detached background workers spawned by checkForUpdate()/maybeAutoUpdate().
  // Must run before version/help handling and must not trigger another check.
  if (parsed.command === UPDATE_CHECK_COMMAND) {
    await runUpdateCheckWorker();
    return;
  }
  if (parsed.command === AUTO_UPDATE_COMMAND) {
    process.exitCode = (await runAutoUpdateWorker({
      version: parsed.args[0] ?? "",
      npmPrefix: parsed.args[1] ?? "",
    }))
      ? 0
      : 1;
    return;
  }

  if (!parsed.command && parsed.flags.mcp) {
    parsed.command = "mcp";
  }

  const isMcpMode = parsed.command === "mcp";

  setCliJsonOutputMode(parsed.flags.json || Boolean(parsed.flags.jq) || isMcpMode);
  setProtocolWarningSuppressed(parsed.flags.json || isMcpMode);

  // Surface a non-fatal invalid-locale/config warning once at entry for
  // every command except `config`, which resolves and prints its own
  // per-subcommand warnings. JSON mode and MCP stdio stay stderr-clean.
  if (!parsed.flags.json && !isMcpMode && parsed.command !== "config") {
    const localeResolution = resolveLocale();
    if (localeResolution.warning) {
      const prefix = localeResolution.value === "en" ? "Hint: " : "提示：";
      console.error(`${prefix}${localeResolution.warning}`);
    }
  }

  // Global --tab / --since come from the parser so `--tab=<id>`, `--since=<seq>`
  // and duplicate flags (last wins) behave consistently (#158).
  const globalTabId = parsed.flags.tab || undefined;
  const globalSince = parsed.flags.since || undefined;

  if (parsed.flags.version) {
    console.log(VERSION);
    return;
  }

  if (!parsed.command) {
    console.log(getHelpText());
    return;
  }

  if (parsed.flags.help) {
    if (parsed.command === "site") {
      const targetAdapter =
        parsed.args[0] === "run"
          ? parsed.args[1]
          : parsed.args[0]?.includes("/")
            ? parsed.args[0]
            : undefined;
      if (targetAdapter) {
        try {
          await siteCommand(["info", targetAdapter], {
            json: parsed.flags.json,
            jq: parsed.flags.jq,
          });
        } catch (error) {
          reportCommandFailure(error, parsed.flags.json);
          process.exitCode = 1;
        }
        return;
      }
    }
    console.log(getCommandHelp(parsed.command) ?? getHelpText());
    return;
  }

  // Reserve stdout strictly for MCP JSON-RPC frames in MCP mode: never run
  // checkForUpdate() or background self-update hooks when serving stdio MCP.
  // `doctor` is strictly read-only (#291): it must not perform the update
  // network check or spawn a detached auto-update worker either.
  const isReadOnlyLocal = parsed.command === "doctor" || parsed.command === "profiles";
  if (!isMcpMode && !isReadOnlyLocal) {
    // Behind the configured update interval (6h default, #199), background
    // refresh and TTY/--json output gates (#38). npm-global installs self-update
    // in a detached worker; --json output stays clean and the foreground command
    // never waits for npm.
    const autoUpdateAllowed =
      !parsed.flags.noAutoUpdate && !isAutoUpdateDisabled();
    checkForUpdate({
      currentVersion: VERSION,
      intervalMs: resolveUpdateInterval().ms,
      ...updateCheckFlags(parsed.flags, process.stderr.isTTY),
      ...(autoUpdateAllowed
        ? {
            onNewer: (latest: string) =>
              maybeAutoUpdate({ currentVersion: VERSION, latest }),
          }
        : {}),
    });
  }

  try {
    // Resolve and validate --session / BB_BROWSER_SESSION before contacting daemon.
    let resolvedSession: string | undefined;
    try {
      resolvedSession = resolveSessionName(parsed.flags.session);
    } catch (error) {
      throw new CliUsageError(
        error instanceof Error ? error.message : String(error),
      );
    }
    setDefaultSession(resolvedSession);

    // Resolve and validate --profile / BB_BROWSER_PROFILE before contacting daemon.
    const rawProfile = parsed.flags.profile ?? process.env.BB_BROWSER_PROFILE;
    const effectiveProfile = rawProfile?.trim() || undefined;
    const nonBrowserCommands = new Set([
      "profiles",
      "skills",
      "config",
      "doctor",
      "guide",
      "star",
      "status",
    ]);
    const isDaemonStopOrStatus =
      parsed.command === "daemon" &&
      (parsed.args[0] === "stop" ||
        parsed.args[0] === "shutdown" ||
        parsed.args[0] === "status");

    // Resolve global launch and remote CDP options before contacting daemon.
    // Preserve tri-state headless (`true` | `false` | `undefined`) so omitted
    // flags inherit the active daemon's mode while explicit `--headless=false`
    // or `BB_CHROME_HEADLESS=0` detects conflicts.
    const envHeadlessRaw = process.env.BB_CHROME_HEADLESS?.trim().toLowerCase();
    const envHeadless =
      envHeadlessRaw === "1" || envHeadlessRaw === "true"
        ? true
        : envHeadlessRaw === "0" || envHeadlessRaw === "false"
          ? false
          : undefined;
    const effectiveHeadless: boolean | undefined =
      parsed.flags.headless !== undefined ? parsed.flags.headless : envHeadless;
    const effectiveProxy =
      parsed.flags.proxy?.trim() || process.env.BB_CHROME_PROXY?.trim() || undefined;
    const effectiveProxyBypass =
      parsed.flags.proxyBypass?.trim() ||
      process.env.BB_CHROME_PROXY_BYPASS?.trim() ||
      undefined;
    const effectiveExecutablePath =
      parsed.flags.executablePath?.trim() ||
      process.env.BB_CHROME_EXECUTABLE_PATH?.trim() ||
      undefined;
    const effectiveCdpUrl = parsed.flags.cdpUrl?.trim() || undefined;
    const rawCdpHeaders =
      parsed.flags.cdpHeaders?.trim() ||
      process.env.BB_BROWSER_CDP_HEADERS?.trim() ||
      "";
    let effectiveCdpHeaders: Record<string, string> | undefined;
    const isBrowserCommand = !nonBrowserCommands.has(parsed.command) && !isDaemonStopOrStatus;
    if (isBrowserCommand) {
      if (effectiveProxy) {
        try {
          parseProxyConfig(effectiveProxy);
        } catch (error) {
          throw new CliUsageError(
            error instanceof Error ? error.message : String(error),
          );
        }
      }
      if (effectiveCdpUrl) {
        try {
          parseCdpUrl(effectiveCdpUrl);
        } catch (error) {
          throw new CliUsageError(
            error instanceof Error ? error.message : String(error),
          );
        }
      }
      if (rawCdpHeaders) {
        try {
          effectiveCdpHeaders = parseCdpHeaders(rawCdpHeaders);
        } catch (error) {
          throw new CliUsageError(
            error instanceof Error ? error.message : String(error),
          );
        }
      }
    }
    setDefaultLaunchOptions({
      headless: effectiveHeadless,
      proxy: effectiveProxy,
      proxyBypass: effectiveProxyBypass,
      executablePath: effectiveExecutablePath,
      cdpUrl: effectiveCdpUrl,
      cdpHeaders: effectiveCdpHeaders,
    });

    const managedLaunchActive = hasManagedLaunchFlags({
      headless: effectiveHeadless,
      proxy: effectiveProxy,
      proxyBypass: effectiveProxyBypass,
      executablePath: effectiveExecutablePath,
    });

    if ((effectiveProfile || managedLaunchActive) && isBrowserCommand) {
      const label = effectiveProfile
        ? "--profile"
        : "managed launch flags (--headless/--proxy/--proxy-bypass/--executable-path)";
      const reason = effectiveProfile
        ? "cannot launch a local profile directory"
        : "cannot apply to an external browser endpoint";
      if (effectiveCdpUrl) {
        throw new CliUsageError(
          `${label} cannot be combined with --cdp-url because an explicit CDP endpoint ${reason}.`,
        );
      }
      if (parsed.flags.cdpHost && !isLocalHost(parsed.flags.cdpHost)) {
        throw new CliUsageError(
          `${label} cannot be combined with non-loopback --cdp-host (${parsed.flags.cdpHost}) because remote browsers ${effectiveProfile ? "cannot mount local profile directories" : "cannot apply local Chrome launch flags"}.`,
        );
      }
      const hasWsUrlFlag = process.argv.some(
        (arg) => arg === "--cdp-ws-url" || arg.startsWith("--cdp-ws-url="),
      );
      if (hasWsUrlFlag) {
        throw new CliUsageError(
          `${label} cannot be combined with --cdp-ws-url because an explicit WebSocket endpoint ${reason}.`,
        );
      }
      if (process.argv.includes("--no-chrome")) {
        throw new CliUsageError(
          `${label} cannot be combined with --no-chrome because an external browser ${reason}.`,
        );
      }
      const envCdpUrl = process.env.BB_BROWSER_CDP_URL?.trim();
      if (envCdpUrl) {
        if (!effectiveProfile) {
          throw new CliUsageError(
            `${label} cannot be combined with BB_BROWSER_CDP_URL because an explicit CDP endpoint ${reason}.`,
          );
        }
        try {
          const parsedUrl = new URL(envCdpUrl);
          if (parsedUrl.protocol === "ws:" || parsedUrl.protocol === "wss:") {
            throw new CliUsageError(
              "--profile cannot be combined with a WebSocket BB_BROWSER_CDP_URL because an explicit WebSocket endpoint cannot launch a local profile directory.",
            );
          }
          if (parsedUrl.hostname && !isLocalHost(parsedUrl.hostname)) {
            throw new CliUsageError(
              `--profile cannot be combined with non-loopback BB_BROWSER_CDP_URL (${parsedUrl.hostname}) because remote browsers cannot mount local profile directories.`,
            );
          }
        } catch (urlError) {
          if (urlError instanceof CliUsageError) throw urlError;
        }
      }
    }

    if (effectiveProfile && isBrowserCommand) {
      try {
        setDefaultProfileOptions(resolveProfileSpec(effectiveProfile));
      } catch (error) {
        throw new CliUsageError(
          error instanceof Error ? error.message : String(error),
        );
      }
    } else {
      setDefaultProfileOptions(null);
    }

    // `--jq` 目前只作用于 site adapter 结果；其它命令带 `--jq` 明确报错，
    // 不再静默忽略（#160 §3）。
    if (parsed.flags.jq && !isJqSupportedCommand(parsed.command)) {
      throw new CliUsageError(
        `--jq 仅支持 site 命令（当前命令: ${parsed.command}）`,
        "用法：bb-browser site <adapter> [args] --jq <expr>",
      );
    }

    // Enforce --tab for commands that require it (registry `tab: "required"`).
    if (isTabRequired(parsed.command) && !globalTabId) {
      throw new CliUsageError(
        "Missing --tab. Run 'bb-browser tab list' to see open tabs.",
      );
    }

    switch (parsed.command) {
      case "open": {
        const url = parsed.args[0];
        const tab = parsed.flags.tab;
        if (!url && tab !== undefined) {
          throw new CliUsageError(
            "错误：缺少 URL 参数",
            "用法：bb-browser open [url] [--tab current|<tabId>]",
          );
        }
        const timeoutMs = parsed.flags.timeoutRaw === undefined
          ? undefined
          : parseTimeoutMs(parsed.flags.timeoutRaw);
        await openCommand(url, {
          json: parsed.flags.json,
          tab,
          waitFor: parsed.flags.waitFor,
          waitNetworkIdle: parsed.flags.waitNetworkIdle,
          timeoutMs,
        });
        break;
      }

      case "batch": {
        const timeoutMs = parsed.flags.timeoutRaw === undefined
          ? undefined
          : parseTimeoutMs(parsed.flags.timeoutRaw);
        await batchCommand(parsed.args, {
          json: parsed.flags.json,
          stdin: parsed.flags.stdin,
          continueOnError: parsed.flags.continueOnError,
          tabId: globalTabId,
          timeoutMs,
        });
        break;
      }

      case "goto": {
        const gotoUrl = parsed.args[0];
        if (!gotoUrl) {
          throw new CliUsageError("用法：bb-browser goto <url> --tab <tabId>");
        }
        const timeoutMs = parsed.flags.timeoutRaw === undefined
          ? undefined
          : parseTimeoutMs(parsed.flags.timeoutRaw);
        await gotoCommand(gotoUrl, {
          json: parsed.flags.json,
          tabId: globalTabId,
          waitFor: parsed.flags.waitFor,
          waitNetworkIdle: parsed.flags.waitNetworkIdle,
          timeoutMs,
        });
        break;
      }

      case "snap": {
        const timeoutMs = parsed.flags.timeoutRaw === undefined
          ? undefined
          : parseTimeoutMs(parsed.flags.timeoutRaw);
        await snapshotCommand({
          json: parsed.flags.json,
          interactive: parsed.flags.interactive,
          compact: parsed.flags.compact,
          diff: parsed.flags.diff,
          maxDepth: parsed.flags.depth,
          selector: parsed.flags.selector,
          tabId: globalTabId,
          waitFor: parsed.flags.waitFor,
          waitNetworkIdle: parsed.flags.waitNetworkIdle,
          timeoutMs,
        });
        break;
      }

      case "click": {
        const ref = parsed.args[0];
        if (!ref) {
          throw new CliUsageError(
            "错误：缺少 ref 参数",
            "用法：bb-browser click <ref> --tab <tabId>",
          );
        }
        const timeoutMs = parsed.flags.timeoutRaw === undefined
          ? undefined
          : parseTimeoutMs(parsed.flags.timeoutRaw);
        await clickCommand(ref, {
          json: parsed.flags.json,
          tabId: globalTabId,
          waitFor: parsed.flags.waitFor,
          waitNetworkIdle: parsed.flags.waitNetworkIdle,
          force: parsed.flags.force,
          timeoutMs,
        });
        break;
      }

      case "hover": {
        const ref = parsed.args[0];
        if (!ref) {
          throw new CliUsageError("错误：缺少 ref 参数");
        }
        await hoverCommand(ref, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "dblclick": {
        const ref = parsed.args[0];
        if (!ref) {
          throw new CliUsageError(
            "错误：缺少 ref 参数",
            "用法：bb-browser dblclick <ref> --tab <tabId>",
          );
        }
        const timeoutMs = parsed.flags.timeoutRaw === undefined
          ? undefined
          : parseTimeoutMs(parsed.flags.timeoutRaw);
        await dblclickCommand(ref, {
          json: parsed.flags.json,
          tabId: globalTabId,
          waitFor: parsed.flags.waitFor,
          waitNetworkIdle: parsed.flags.waitNetworkIdle,
          force: parsed.flags.force,
          timeoutMs,
          button: parsed.flags.button,
        });
        break;
      }

      case "drag": {
        const source = parsed.args[0];
        const target = parsed.args[1];
        if (!source || !target) {
          throw new CliUsageError(
            "错误：缺少源/目标 ref 参数",
            "用法：bb-browser drag <sourceRef> <targetRef> --tab <tabId>",
          );
        }
        await dragCommand(source, target, {
          json: parsed.flags.json,
          tabId: globalTabId,
          button: parsed.flags.button,
        });
        break;
      }

      case "mouse": {
        if (parsed.args.length === 0) {
          throw new CliUsageError(
            "错误：缺少 mouse 子动作",
            "用法：bb-browser mouse <move|down|up|wheel> ... --tab <tabId>",
          );
        }
        await mouseCommand(parsed.args, {
          json: parsed.flags.json,
          tabId: globalTabId,
          button: parsed.flags.button,
        });
        break;
      }

      case "check": {
        const ref = parsed.args[0];
        if (!ref) {
          throw new CliUsageError("错误：缺少 ref 参数");
        }
        await checkCommand(ref, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "uncheck": {
        const ref = parsed.args[0];
        if (!ref) {
          throw new CliUsageError("错误：缺少 ref 参数");
        }
        await uncheckCommand(ref, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "fill": {
        const ref = parsed.args[0];
        const text = parsed.args[1];
        if (!ref || text === undefined) {
          throw new CliUsageError("用法：bb-browser fill <ref> <text> --tab <tabId>");
        }
        const timeoutMs = parsed.flags.timeoutRaw === undefined
          ? undefined
          : parseTimeoutMs(parsed.flags.timeoutRaw);
        await fillCommand(ref, text, {
          json: parsed.flags.json,
          tabId: globalTabId,
          force: parsed.flags.force,
          waitFor: parsed.flags.waitFor,
          waitNetworkIdle: parsed.flags.waitNetworkIdle,
          timeoutMs,
        });
        break;
      }

      case "type": {
        const ref = parsed.args[0];
        const text = parsed.args[1];
        if (!ref || text === undefined) {
          throw new CliUsageError("用法：bb-browser type <ref> <text> --tab <tabId>");
        }
        const timeoutMs = parsed.flags.timeoutRaw === undefined
          ? undefined
          : parseTimeoutMs(parsed.flags.timeoutRaw);
        await typeCommand(ref, text, {
          json: parsed.flags.json,
          tabId: globalTabId,
          force: parsed.flags.force,
          waitFor: parsed.flags.waitFor,
          waitNetworkIdle: parsed.flags.waitNetworkIdle,
          timeoutMs,
        });
        break;
      }

      case "select": {
        const ref = parsed.args[0];
        const value = parsed.args[1];
        if (!ref || value === undefined) {
          throw new CliUsageError("用法：bb-browser select <ref> <value> --tab <tabId>");
        }
        await selectCommand(ref, value, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "upload": {
        let target = parsed.args[0];
        let filePaths = parsed.args.slice(1);
        if (parsed.flags.selector && parsed.args.length > 0) {
          if (parsed.args[0] === parsed.flags.selector) {
            filePaths = parsed.args.slice(1);
          } else {
            filePaths = parsed.args;
            target = "";
          }
        }
        if (!target && !parsed.flags.selector) {
          throw new CliUsageError(
            "错误：缺少 ref 或 selector 参数",
            "用法：bb-browser upload <ref|selector> <file-paths...> [--nth <index>] --tab <tabId>",
          );
        }
        if (filePaths.length === 0) {
          throw new CliUsageError(
            "错误：缺少待上传的文件路径",
            "用法：bb-browser upload <ref|selector> <file-paths...> [--nth <index>] --tab <tabId>",
          );
        }
        await uploadCommand(target, filePaths, {
          json: parsed.flags.json,
          tabId: globalTabId,
          selector: parsed.flags.selector,
          nth: parsed.flags.nth,
        });
        break;
      }

      case "download": {
        const source = parsed.args[0];
        const outputPath = parsed.args[1];
        const timeoutMs = parsed.flags.timeoutRaw === undefined
          ? undefined
          : parseTimeoutMs(parsed.flags.timeoutRaw);
        if (source === "list") {
          await downloadCommand("list", undefined, {
            json: parsed.flags.json,
            tabId: globalTabId,
            since: globalSince,
          });
          break;
        }
        if (source === "wait") {
          if (!outputPath) {
            throw new CliUsageError(
              "错误：缺少输出路径",
              "用法：bb-browser download wait <path> [--timeout <ms>] [--since <seq>] --tab <tabId>",
            );
          }
          await downloadCommand("wait", outputPath, {
            json: parsed.flags.json,
            tabId: globalTabId,
            timeoutMs,
            since: globalSince,
          });
          break;
        }
        if (!source || !outputPath) {
          throw new CliUsageError(
            "错误：缺少图片 URL/ref 或输出路径",
            "用法：bb-browser download <url|ref> <path> [--timeout <ms>] --tab <tabId>",
          );
        }
        await downloadCommand(source, outputPath, {
          json: parsed.flags.json,
          tabId: globalTabId,
          timeoutMs,
        });
        break;
      }

      case "eval": {
        // Resolve the script from an inline positional, `--file`, `--stdin`,
        // or positional `-` (stdin) before any daemon/browser work (#356).
        // Conflict / IO / empty / size errors are thrown here and never
        // start the daemon.
        const resolved = await resolveEvalScript(parsed);
        const script = resolved?.script;
        if (!script) {
          throw new CliUsageError(
            "用法：bb-browser eval <script> | --file <path> | --stdin | - [--tab <tabId> | --domain <host>] [--args <json>] [--timeout <ms>] [--scoped]",
          );
        }
        // Strict parse + range check before evalCommand() can ensure the daemon
        // or touch the browser (#183), same rule as press/screenshot (#42).
        const timeoutMs = parsed.flags.timeoutRaw === undefined
          ? undefined
          : parseTimeoutMs(parsed.flags.timeoutRaw);
        // `eval` accepts --tab or --domain (registry `tab: "tab-or-domain"`);
        // the XOR-style check happens here before any daemon/browser work.
        if (
          isTabOrDomainCommand(parsed.command) &&
          !globalTabId &&
          !parsed.flags.domain
        ) {
          throw new CliUsageError(
            "Missing --tab or --domain. Run 'bb-browser tab list' to see open tabs.",
          );
        }
        await evalCommand(script, {
          json: parsed.flags.json,
          tabId: globalTabId,
          domain: parsed.flags.domain,
          args: parsed.flags.args,
          timeoutMs,
          scoped: parsed.flags.scoped,
        });
        break;
      }

      case "read": {
        const url = parsed.args[0];
        if (!url && !globalTabId) {
          throw new CliUsageError(
            "Missing --tab or <url>. Run 'bb-browser tab list' to see open tabs, or pass a URL directly.",
            "用法：bb-browser read [url] [--tab <tabId>] [--outline] [--filter <pattern>] [--selector <sel>] [--raw] [--llms index|full] [--require-md]",
          );
        }
        const timeoutMs = parsed.flags.timeoutRaw === undefined
          ? undefined
          : parseTimeoutMs(parsed.flags.timeoutRaw);
        await readCommand(url, {
          json: parsed.flags.json,
          tabId: globalTabId,
          outline: parsed.flags.outline,
          filter: parsed.flags.filter,
          selector: parsed.flags.selector,
          raw: parsed.flags.raw,
          llms: parsed.flags.llms,
          requireMd: parsed.flags.requireMd,
          timeoutMs,
          allowedDomains: parsed.flags.allowedDomains,
          contentBoundaries: parsed.flags.contentBoundaries,
        });
        break;
      }

      case "get": {
        const subCommand = parsed.args[0];
        if (!subCommand) {
          throw new CliUsageError(
            "用法：bb-browser get <text|url|title|value|html|attr|count|box> [args...] --tab <tabId>",
          );
        }
        if (subCommand === "attr") {
          const attrName = parsed.args[1];
          const ref = parsed.args[2];
          if (!attrName || !ref) {
            throw new CliUsageError(
              "用法：bb-browser get attr <name> <ref> --tab <tabId>",
            );
          }
          await getCommand(attrName, ref, { json: parsed.flags.json, tabId: globalTabId });
          break;
        }
        if (subCommand === "count") {
          const selector = parsed.args[1] ?? parsed.flags.selector;
          if (!selector) {
            throw new CliUsageError(
              "用法：bb-browser get count <selector> --tab <tabId>",
            );
          }
          await getCommand("count", selector, {
            json: parsed.flags.json,
            tabId: globalTabId,
            selector: parsed.flags.selector,
          });
          break;
        }
        if (subCommand === "box") {
          const target = parsed.args[1];
          if (!target && !parsed.flags.selector) {
            throw new CliUsageError(
              "用法：bb-browser get box <ref|selector> --tab <tabId>",
            );
          }
          await getCommand("box", target, {
            json: parsed.flags.json,
            tabId: globalTabId,
            selector: parsed.flags.selector,
          });
          break;
        }
        if (!["text", "url", "title", "value", "html"].includes(subCommand)) {
          throw new CliUsageError(
            `错误：未知属性 "${subCommand}"`,
            "支持的属性：text, url, title, value, html, attr, count, box",
          );
        }
        const ref = parsed.args[1];
        await getCommand(subCommand as GetAttribute, ref, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "find": {
        const kind = parsed.args[0];
        const query = parsed.args[1];
        if (!kind || !query) {
          throw new CliUsageError(
            "用法：bb-browser find <role|text|label|testid|css> <query> [action] [action-args...] --tab <tabId>",
          );
        }
        const action = parsed.args[2];
        const actionArgs = action ? parsed.args.slice(3) : [];
        await findCommand(kind, query, action, actionArgs, {
          json: parsed.flags.json,
          tabId: globalTabId,
          name: parsed.flags.name,
          exact: parsed.flags.exact,
          nth: parsed.flags.nth,
          limit: parsed.flags.limit,
          force: parsed.flags.force,
        });
        break;
      }

      case "clipboard": {
        const action = parsed.args[0];
        if (!action) {
          throw new CliUsageError(
            "用法：bb-browser clipboard <read|write> [text] --tab <tabId>",
          );
        }
        const text = parsed.args.length > 1 ? parsed.args.slice(1).join(" ") : undefined;
        await clipboardCommand(action, text, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "daemon": {
        const argvAfterDaemon = parsed.commandIndex !== undefined
          ? process.argv.slice(parsed.commandIndex + 1)
          : process.argv.slice(3);
        const action = resolveDaemonCli(argvAfterDaemon, parsed.args);
        if (action.kind === "status") {
          await statusCommand({ json: parsed.flags.json });
          break;
        }
        if (action.kind === "stop") {
          await shutdownCommand({ json: parsed.flags.json });
          break;
        }
        if (action.kind === "start") {
          await startCommand({ json: parsed.flags.json, daemonArgs: action.args });
          break;
        }

        const daemonPath = getDaemonPath();
        const { spawn } = await import("node:child_process");
        const fgSpec = buildForegroundDaemonSpawnSpec(
          daemonPath,
          action.args,
          process.env,
          effectiveCdpHeaders,
        );
        const child = spawn(process.execPath, fgSpec.args, {
          stdio: "inherit",
          env: fgSpec.env,
        });
        child.on("exit", (code, signal) => {
          if (signal) {
            process.kill(process.pid, signal);
            return;
          }
          process.exitCode = code ?? 0;
        });
        return;
      }

      case "close": {
        await closeCommand({ json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "back": {
        await backCommand({ json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "forward": {
        await forwardCommand({ json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "reload": {
        await reloadCommand({ json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "screenshot": {
        const outputPath = parsed.args[0];
        // Same rule as press: strict parse + range check before screenshotCommand()
        // can call ensureDaemon() / spawn Chrome.
        const timeoutMs = parsed.flags.timeoutRaw === undefined
          ? undefined
          : parseTimeoutMs(parsed.flags.timeoutRaw);
        await screenshotCommand(outputPath, {
          json: parsed.flags.json,
          tabId: globalTabId,
          full: parsed.flags.full,
          ref: parsed.flags.ref,
          format: parsed.flags.format,
          quality: parsed.flags.quality,
          annotate: parsed.flags.annotate,
          waitFor: parsed.flags.waitFor,
          waitNetworkIdle: parsed.flags.waitNetworkIdle,
          timeoutMs,
        });
        break;
      }

      case "pdf": {
        const pdfPath = parsed.args[0];
        await pdfCommand(pdfPath, {
          json: parsed.flags.json,
          tabId: globalTabId,
          landscape: parsed.flags.landscape,
          printBackground: parsed.flags.printBackground,
          headerFooter: parsed.flags.headerFooter,
          preferCssPageSize: parsed.flags.preferCssPageSize,
          scale: parsed.flags.scale,
          paperWidth: parsed.flags.paperWidth,
          paperHeight: parsed.flags.paperHeight,
          marginTop: parsed.flags.marginTop,
          marginBottom: parsed.flags.marginBottom,
          marginLeft: parsed.flags.marginLeft,
          marginRight: parsed.flags.marginRight,
          pageRanges: parsed.flags.pageRanges,
        });
        break;
      }

      case "press": {
        const key = parsed.args[0];
        if (!key) {
          throw new CliUsageError("用法：bb-browser press <key> --tab <tabId>");
        }
        // `press` / `screenshot` accept --timeout. Strict parse + range check
        // (#42 / #31) must run before the command can call ensureDaemon() and
        // spawn Chrome on first use.
        const timeoutMs = parsed.flags.timeoutRaw === undefined
          ? undefined
          : parseTimeoutMs(parsed.flags.timeoutRaw);
        await pressCommand(key, {
          json: parsed.flags.json,
          tabId: globalTabId,
          waitFor: parsed.flags.waitFor,
          waitNetworkIdle: parsed.flags.waitNetworkIdle,
          timeoutMs,
        });
        break;
      }

      case "wait": {
        const timeoutMs = parsed.flags.timeoutRaw === undefined
          ? undefined
          : parseTimeoutMs(parsed.flags.timeoutRaw);
        await waitCommand(parsed.args, {
          json: parsed.flags.json,
          tabId: globalTabId,
          state: parsed.flags.state,
          text: parsed.flags.text,
          url: parsed.flags.url,
          load: parsed.flags.load,
          fn: parsed.flags.fn,
          timeoutMs,
        });
        break;
      }

      case "scroll": {
        const direction = parsed.args[0];
        const pixelsOrTarget = parsed.args[1];
        if (!direction) {
          throw new CliUsageError(
            "用法：bb-browser scroll <up|down|left|right> [pixels] [--selector <sel>] --tab <tabId>",
            "      bb-browser scroll into-view <ref|selector> --tab <tabId>",
          );
        }
        await scrollCommand(direction, pixelsOrTarget, {
          json: parsed.flags.json,
          tabId: globalTabId,
          selector: parsed.flags.selector,
        });
        break;
      }

      case "resize": {
        await resizeCommand(parsed.args[0] ?? "", parsed.args[1] ?? "", {
          json: parsed.flags.json,
          tabId: globalTabId,
          scale: parsed.flags.scale,
          mobile: parsed.flags.mobile,
        });
        break;
      }

      case "emulate": {
        await emulateCommand({
          json: parsed.flags.json,
          tabId: globalTabId,
          device: parsed.flags.device,
          colorScheme: parsed.flags.colorScheme,
          reducedMotion: parsed.flags.reducedMotion,
          media: parsed.flags.media,
          mobile: parsed.flags.mobile,
          scale: parsed.flags.scale,
          reset: parsed.flags.reset,
        });
        break;
      }

      case "tab": {
        await tabCommand(parsed.args, {
          json: parsed.flags.json,
          globalTabId,
          isolatedContext: parsed.flags.isolatedContext,
        });
        break;
      }

      case "session": {
        await sessionCommand(parsed.args, { json: parsed.flags.json });
        break;
      }

      case "auth": {
        await authCommand(parsed.args, {
          json: parsed.flags.json,
          tabId: globalTabId,
          url: parsed.flags.url,
          username: parsed.flags.username,
          password: parsed.flags.password,
          usernameSelector: parsed.flags.usernameSelector,
          passwordSelector: parsed.flags.passwordSelector,
          submitSelector: parsed.flags.submitSelector,
          noSubmit: parsed.flags.noSubmit,
        });
        break;
      }

      case "status": {
        await statusCommand({ json: parsed.flags.json });
        break;
      }

      case "doctor": {
        await doctorCommand({
          json: parsed.flags.json,
          cdpHost: parsed.flags.cdpHost,
          cdpPort: parsed.flags.port,
          cdpUrl: parsed.flags.cdpUrl,
          cdpHeaders: parsed.flags.cdpHeaders,
          executablePath: parsed.flags.executablePath,
          proxy: parsed.flags.proxy,
          profile: parsed.flags.profile,
        });
        break;
      }

      case "profiles": {
        await profilesCommand({
          json: parsed.flags.json,
        });
        break;
      }

      case "frame": {
        const selectorOrSub = parsed.args[0];
        if (!selectorOrSub) {
          throw new CliUsageError(
            "用法：bb-browser frame list --tab <tabId>",
            "      bb-browser frame <target> --tab <tabId>\n      bb-browser frame main --tab <tabId>",
          );
        }
        if (selectorOrSub === "list") {
          await frameListCommand({ json: parsed.flags.json, tabId: globalTabId });
        } else if (selectorOrSub === "main") {
          await frameMainCommand({ json: parsed.flags.json, tabId: globalTabId });
        } else {
          await frameCommand(selectorOrSub, { json: parsed.flags.json, tabId: globalTabId });
        }
        break;
      }

      case "dialog": {
        const subCommand = parsed.args[0];
        if (!subCommand) {
          throw new CliUsageError(
            "用法：bb-browser dialog <accept|dismiss|status|disarm> [text] --tab <tabId>",
          );
        }
        const promptText = parsed.args[1];
        await dialogCommand(subCommand, promptText, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "network": {
        const subCommand = parsed.args[0] || "requests";
        const urlOrFilter = parsed.args[1];
        const abort = parsed.flags.abort === true;
        const withBody = parsed.flags.withBody === true;
        const body = parsed.flags.body;
        const headers = parsed.flags.headers;
        const resourceType = parsed.flags.resourceType;
        const method = parsed.flags.method;
        const statusFilter = parsed.flags.status;
        const excludeStatic = parsed.flags.excludeStatic === true;
        const filter = parsed.flags.filter;
        const limit = parsed.flags.limit;
        const limitRaw = parsed.rawValues?.limit;
        await networkCommand(subCommand, urlOrFilter, {
          json: parsed.flags.json,
          abort,
          body,
          headers,
          resourceType,
          withBody,
          tabId: globalTabId,
          since: globalSince,
          method,
          status: statusFilter,
          excludeStatic,
          filter,
          limit,
          limitRaw,
        });
        break;
      }

      case "console": {
        const clear = parsed.flags.clear === true;
        await consoleCommand({ json: parsed.flags.json, clear, tabId: globalTabId, since: globalSince });
        break;
      }

      case "errors": {
        const clear = parsed.flags.clear === true;
        await errorsCommand({ json: parsed.flags.json, clear, tabId: globalTabId, since: globalSince });
        break;
      }

      case "cookies": {
        await cookiesCommand({
          json: parsed.flags.json,
          tabId: globalTabId,
          parsed,
        });
        break;
      }

      case "storage": {
        await storageCommand({
          json: parsed.flags.json,
          tabId: globalTabId,
          parsed,
        });
        break;
      }

      case "state": {
        await stateCommand({
          json: parsed.flags.json,
          tabId: globalTabId,
          parsed,
        });
        break;
      }

      case "source": {
        const srcSubCmd = parsed.args[0];
        const srcPattern = parsed.args[1];
        if (!srcSubCmd || !srcPattern) {
          throw new CliUsageError("用法：bb-browser source grep <pattern> --tab <tabId>");
        }
        await sourceCmd(srcSubCmd, srcPattern, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "trace": {
        const subCmd = parsed.args[0] as 'start' | 'stop' | 'status' | 'events' | 'body' | 'export' | undefined;
        if (!subCmd || !['start', 'stop', 'status', 'events', 'body', 'export'].includes(subCmd)) {
          throw new CliUsageError(
            "用法：bb-browser trace <start|stop|export|status|events|body> [path|requestId] [--tab <tabId>]",
          );
        }
        const f = parsed.flags as Record<string, unknown>;
        await traceCommand(subCmd, {
          json: parsed.flags.json,
          tabId: globalTabId,
          since: globalSince,
          type: f.type as string | undefined,
          filter: f.filter as string | undefined,
          limit: f.limit as number | undefined,
          requestId: (f["request-id"] as string | undefined) || (subCmd === "body" ? parsed.args[1] : undefined),
          excludeStatic: f.excludeStatic as boolean | undefined,
          path: subCmd === "stop" || subCmd === "export" ? parsed.args[1] : undefined,
          screenshots: parsed.flags.screenshots,
          snapshots: parsed.flags.snapshots,
        });
        break;
      }

      case "record": {
        const subCmd = parsed.args[0] as "start" | "stop" | "status" | undefined;
        if (!subCmd || !["start", "stop", "status"].includes(subCmd)) {
          throw new CliUsageError(
            "用法：bb-browser record <start|stop|status> [path] [--cursor] [--tab <tabId>]",
          );
        }
        await recordCommand(subCmd, subCmd === "start" ? parsed.args[1] : undefined, {
          json: parsed.flags.json,
          tabId: globalTabId,
          cursor: parsed.flags.cursor,
        });
        break;
      }

      case "config": {
        configCommand(parsed.args, { json: parsed.flags.json });
        break;
      }

      case "mcp": {
        await mcpCommand({
          groups: parsed.flags.group,
          session: resolvedSession,
          port: parsed.flags.port,
          cdpHost: parsed.flags.cdpHost,
        });
        break;
      }

      case "skills": {
        const f = parsed.flags as Record<string, unknown>;
        await skillsCommand(parsed.args, {
          json: parsed.flags.json,
          target: f.target as string | undefined,
          dir: f.dir as string | undefined,
          ref: f.ref as string | undefined,
          global: parsed.flags.global === true,
          force: parsed.flags.force === true,
        });
        break;
      }

      case "site": {
        await siteCommand(parsed.args, {
          json: parsed.flags.json,
          jq: parsed.flags.jq,
          rawEnvelope: parsed.flags.rawEnvelope,
          days: parsed.flags.days,
          tabId: globalTabId,
          // adapter 自己的 --flag 会被全局 parseArgs 丢弃，这里透传原始 argv
          rawArgs: process.argv.slice(2),
        });
        break;
      }

      case "star": {
        const { execSync } = await import("node:child_process");
        try {
          execSync("gh auth status", { stdio: "pipe" });
        } catch {
          console.error(starGhHint(getCliLocale()));
          process.exitCode = 1; return;
        }
        const repos = ["ID-VerNe/bb-browser", "ID-VerNe/bb-sites"];
        for (const repo of repos) {
          try {
            execSync(`gh api user/starred/${repo} -X PUT`, { stdio: "pipe" });
            console.log(`Starred ${repo}`);
          } catch {
            console.log(`Already starred or failed: ${repo}`);
          }
        }
        console.log("\nThanks for your support!");
        break;
      }

      case "guide": {
        console.log(getGuideText(getCliLocale()));
        break;
      }

      default: {
        const en = getCliLocale() === "en";
        throw new CliUsageError(
          en
            ? `Unknown command "${parsed.command}"`
            : `错误：未知命令 "${parsed.command}"`,
          en
            ? "Run bb-browser --help to see available commands"
            : "运行 bb-browser --help 查看可用命令",
        );
      }
    }
  } catch (error) {
    if (isMcpMode) {
      const message = error instanceof Error ? error.message : String(error);
      const prefix = getCliLocale() === "en" ? "Error: " : "错误：";
      console.error(`${prefix}${message}`);
      process.exitCode = 1;
      return;
    }
    if (error instanceof CliExitError) {
      process.exitCode = 1;
      return;
    }
    if (error instanceof CliUsageError) {
      process.exitCode = reportCliUsageError(error, parsed.flags.json);
      return;
    }

    // Generic command failure. Errors carrying tab context (e.g. open's
    // post-navigation wait timeout, #208) render extra machine-readable
    // fields / a text `tab:` line; other errors keep the historical output.
    process.exitCode = reportCommandFailure(error, parsed.flags.json);
    return;
  }
}

main().then(() => {
  if (process.exitCode === undefined) process.exitCode = 0;
});
