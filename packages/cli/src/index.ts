/**
 * bb-browser CLI 入口
 */

import { BUILD_VERSION, resolveSessionName } from "@bb-browser/shared";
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
import { evalCommand } from "./commands/eval.js";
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
import { shutdownCommand, startCommand, statusCommand, resolveDaemonCli } from "./commands/daemon.js";
import { getDaemonPath, setProtocolWarningSuppressed } from "./daemon-manager.js";
import { getCommandHelp } from "./command-help.js";
import { isTabRequired, isTabOrDomainCommand } from "./command-registry.js";
import { setDefaultSession, setJqExpression } from "./client.js";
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

const VERSION = BUILD_VERSION;

// Commands requiring --tab are declared as `tab: "required"` in the command
// registry (see `isTabRequired` in command-registry.ts). `eval` uses a
// separate --tab|--domain check below; `auth login` validates its own tab.

const HELP_TEXT = `
bb-browser - AI Agent 浏览器自动化工具

安装：
  npm install -g @id-verne/bb-browser

提示：大多数数据获取任务请直接使用 site 命令，无需手动操作浏览器：
  bb-browser site list                    查看所有可用命令
  bb-browser site twitter/search "AI"     示例：搜索推文

用法：
  bb-browser <command> [options]

开始使用：
  site recommend               推荐你可能需要的 adapter（基于浏览历史）
  site list                    列出所有 adapter
  site search <query>          按关键词搜索 adapter
  site info <name>             查看 adapter 用法（参数、返回值、示例）
  site <name> [args]           运行 adapter
  site update                  更新社区 adapter 库
  guide                        如何把任何网站变成 adapter
  star                         ⭐ Star bb-browser on GitHub

浏览器操作：
  open [url] [--tab]           打开 URL（省略 url 创建 about:blank；新 tab 或指定 tab；支持等待选项）
  batch "<cmd1>" "<cmd2>" ...  单次请求顺序执行多条命令（支持 --stdin / --continue-on-error）
  goto <url> --tab <id>        在当前 tab 导航到新 URL（保持上下文；支持等待选项）
  snap [-i] [-c] [-d <n>] [--diff] 获取页面快照 (--tab required；别名 snapshot；支持等待选项)
  click <ref>                  点击元素 (--tab required；支持导航后等待选项)
  dblclick <ref> [--button]    双击元素 (--tab required)
  drag <src> <target> [--button] 拖拽元素到另一元素 (--tab required)
  mouse <move|down|up|wheel>  原始鼠标坐标/按键/滚轮事件 (--tab required)
  hover <ref>                  悬停元素 (--tab required)
  fill <ref> <text>            填充输入框 (--tab required；支持等待选项)
  type <ref> <text>            逐字符输入 (--tab required；支持等待选项)
  check/uncheck <ref>          勾选/取消复选框 (--tab required)
  select <ref> <val>           下拉框选择 (--tab required)
  upload <ref|sel> <files...>  上传本地文件 (--tab required)
  press <key>                  发送按键/组合键（Control+a、Ctrl+V；Ctrl+V 不保证原生粘贴）(--tab required；支持等待选项)
  clipboard <read|write> [txt] 读写页面剪贴板文本 (--tab required)
  scroll <dir> [px] [-s sel]   滚动页面或容器 (--tab required)
  scroll into-view <ref|sel>   滚动直到目标元素进入视口 (--tab required)

页面信息：
  read [url] [options]         提取页面可读 Markdown（活动 tab 需 --tab；传 URL 时直连不启动 Chrome，支持 --llms/--outline/--filter）
  get text|url|title|value|html|attr|count|box [args...]
                               获取页面内容、任意属性、元素数量或边界框 (--tab required)
  screenshot [path] [--full|--ref <r>] [--format] [--quality]
                               截图/元素裁剪/整页 (--tab required；支持 --wait-for/--wait-network-idle)
  pdf [path] [--landscape] [--print-background] [--scale] [--paper-*] [--margin-*]
                               打印当前页面为 PDF (--tab required)
  download <url|ref> <path>    下载页面图片到本地 (--tab required)
  eval "<js>" [--domain d]     执行 JavaScript (--tab or --domain)
  wait <sel|ms> [--state s]   等待元素状态/文本/URL/加载/JS 条件或固定毫秒（纯毫秒无需 --tab）

标签页与会话：
  tab [list|new|select]        管理标签页（tab new --isolated-context <name> [url]）
  tab select <ref>             切换到指定标签页（短 ID / targetId / 索引）
  session [list|close|close-all]  管理隔离浏览器上下文会话
  auth <save|login|list|delete>   AES-256-GCM 加密凭证库与登录表单填充
  close                        关闭标签页 (--tab required)
  status                       查看受管浏览器状态

导航：
  back / forward / reload      后退 / 前进 / 刷新 (--tab required)

Frame / 对话框：
  frame list                   列出页面所有 frame（含同源、跨域 OOPIF 与嵌套）(--tab required)
  frame <target>               切换到 iframe（支持 CSS 选择器、ref、name 或 URL）(--tab required)
  frame main                   回到主 frame (--tab required)
  dialog accept [text]         先 arm 再触发；已有待处理对话框时直接接受它 (--tab required)
  dialog dismiss               先 arm 再触发；已有待处理对话框时直接取消它 (--tab required)
  dialog status                查看待处理对话框、已装配处理器与自动接受状态 (--tab required)
  dialog disarm                解除已装配的对话框处理器（不影响已打开弹窗）(--tab required)

调试：
  network requests [filter]    查看网络请求 (--tab required)
  network route <pattern> [--abort | --body <json> [--status <n>]]
                               拦截请求：阻断或改写响应 (--tab required)
  network unroute              移除所有拦截规则 (--tab required)
  network clear                清空请求记录 (--tab required)
  cookies <list|get|set|delete|clear>  管理 cookies (--tab required)
  storage <list|get|set|delete|clear> 管理 localStorage/sessionStorage (--tab required)
  state save|load <name>       保存/恢复 cookies+localStorage 快照 (--tab required)
  source grep <pattern>        搜索已加载 JS 源码 (--tab required)
  console [--clear]            查看/清空控制台 (--tab required)
  errors [--clear]             查看/清空 JS 错误 (--tab required)
  trace start [--tab <id>]     录制操作+网络的统一时间线
  trace events [--type action|request] 查看时间线（支持 --since/--filter/--tab）
  trace body <requestId>       获取某个请求的 response body
  trace stop                   停止录制（数据保留）
  trace status                 查看录制状态
  daemon [start|status|stop|shutdown]  管理 daemon
  daemon --foreground|run [daemon opts] 前台运行 daemon（沙箱/Job Object/进程管理器）
  mcp [--group <groups>]       启动原生 stdio MCP server（也可直接传 --mcp）

配置：
  config [list]                查看本机配置（更新检查间隔等）
  config get update-interval   查看更新检查间隔（默认 6h）
  config set update-interval <duration>  设置更新检查间隔（30m/6h/1d，范围 1m~30d）
  config unset update-interval 恢复默认 6h

诊断：
  doctor [--json] [--cdp-host <h>] [--port <n>]
                               只读检查 Node/目录权限/浏览器/CDP/daemon/site；不启动浏览器、不写文件，有失败项时退出码 1

内置技能（离线可用，无需 daemon/Chrome）：
  skills list [--json]         列出随包发布的 Agent skill（名称、描述、参考文件数）
  skills get <name> [--ref f] 原样输出 SKILL.md 或 references/<file>
  skills install [name|all]    安装到 .agents/skills（--target claude|all、--global、--dir、--force）

选项：
  --json               以 JSON 格式输出
  --port <n>           指定 Chrome CDP 端口
  --cdp-host <host>    指定 Chrome CDP host（默认 127.0.0.1；WSL2 连 Windows 侧 Chrome）
  --openclaw           优先复用 OpenClaw 浏览器实例
  --jq <expr>          对 adapter JSON 结果应用 jq 过滤（仅 site 命令支持）
  -i, --interactive    只输出可交互元素（snap 命令）
  -c, --compact        移除空结构节点（snap 命令）
  -d, --depth <n>      限制树深度（snap 命令）
  -s, --selector <sel> 限定 CSS 选择器范围（snap 命令）
      --diff           与该标签页最近一次兼容快照比较（snap 命令）
  --tab <tabId>        指定操作的标签页 ID
  --session <name>     使用隔离的命名会话（也可设 BB_BROWSER_SESSION）
  --since <seq>        增量查询（network/console/errors/trace events）
  --type <t>           过滤事件类型（trace events: action/request/response）；storage 可指定 local/session
  --filter <str>       URL 或文字过滤（trace events/network requests/cookies）
  --domain <d>         cookie 域名作用域
  --path <p>           cookie path 作用域
  --expires <sec>      cookie 过期 Unix 秒（0 为会话 cookie）
  --same-site <p>      cookie SameSite：strict/lax/none
  --secure             仅 HTTPS 发送 cookie
  --http-only          禁止 JavaScript 读取 cookie
  --all                clear 时清理整个浏览器上下文
  --origin <o>         storage 目标 origin
  --exclude-static     排除静态资源（trace events/network requests）
  --limit <n>          限制返回条数
  --request-id <id>    请求 ID（trace body）
  --wait-for <js>      open/goto/snap/click/dblclick/fill/type/press 轮询布尔表达式（异步内容就绪等）
  --timeout <ms>       --wait-for/--wait-network-idle 超时（默认 5000），或 eval 单条执行超时（默认 30000；上限 2147483647）
  --full               screenshot 截取整页（与 --ref 互斥）
  --ref <ref>          screenshot 只截取指定元素（与 --full 互斥）
  --format <png|jpeg|webp>  screenshot 图片格式（默认 png）
  --quality <0-100>    screenshot jpeg/webp 压缩质量
  --wait-network-idle  open/goto/snap/click/dblclick/fill/type/press/screenshot 等待网络空闲（连续 500ms 无在途请求）
  --state <s>          wait：选择器目标状态 visible|hidden|attached|detached（默认 visible）
  --text <str>         wait：等待可见文本包含子串
  --url <pattern>      wait：等待 URL 匹配 glob（*、?）或子串
  --load <s>           wait：等待 load|domcontentloaded|networkidle
  --fn <js>            wait：轮询布尔 JS 表达式直到为真
  --help, -h           显示帮助（bb-browser <command> --help 查看单命令选项）
  --version, -v        显示版本号
  --mcp                无其他命令时启动 stdio MCP server（等价于 bb-browser mcp）
  --group <groups>     MCP 模式限定暴露的工具组（逗号分隔，如 navigate,observe,interact,site）
  --no-auto-update     禁用后台自动更新（也可设 BB_BROWSER_NO_AUTO_UPDATE=1）
`.trim();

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
      console.error(`错误：${message}`);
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

  setJqExpression(parsed.flags.jq);
  setProtocolWarningSuppressed(parsed.flags.json || isMcpMode);

  // Global --tab / --since come from the parser so `--tab=<id>`, `--since=<seq>`
  // and duplicate flags (last wins) behave consistently (#158).
  const globalTabId = parsed.flags.tab || undefined;
  const globalSince = parsed.flags.since || undefined;

  if (parsed.flags.version) {
    console.log(VERSION);
    return;
  }

  if (!parsed.command) {
    console.log(HELP_TEXT);
    return;
  }

  if (parsed.flags.help) {
    console.log(getCommandHelp(parsed.command) ?? HELP_TEXT);
    return;
  }

  // Reserve stdout strictly for MCP JSON-RPC frames in MCP mode: never run
  // checkForUpdate() or background self-update hooks when serving stdio MCP.
  // `doctor` is strictly read-only (#291): it must not perform the update
  // network check or spawn a detached auto-update worker either.
  const isReadOnlyDoctor = parsed.command === "doctor";
  if (!isMcpMode && !isReadOnlyDoctor) {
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
        const script = parsed.args[0];
        if (!script) {
          throw new CliUsageError(
            "用法：bb-browser eval <script> [--tab <tabId>] [--domain <domain>] [--args <json>] [--timeout <ms>] [--scoped]",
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
        const child = spawn(process.execPath, [daemonPath, ...action.args], {
          stdio: "inherit",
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
          openclaw: parsed.flags.openclaw,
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
          console.error("需要先安装并登录 GitHub CLI: https://cli.github.com");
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
        console.log(`How to turn any website into a bb-browser site adapter
=======================================================

1. REVERSE ENGINEER the API
   bb-browser network clear --tab <tabId>
   bb-browser reload --tab <tabId>
   bb-browser network requests --filter "api" --with-body --json --tab <tabId>

2. TEST if direct fetch works (Tier 1)
   bb-browser eval "fetch('/api/endpoint',{credentials:'include'}).then(r=>r.json())" --tab <tabId>

3. WRITE the adapter (one JS file per operation)

4. TEST it
   Save to ~/.bb-browser/sites/platform/command.js (private, takes priority)
   bb-browser site platform/command "test query" --json

5. CONTRIBUTE
   Full guide: https://github.com/ID-VerNe/bb-sites/blob/main/SKILL.md`);
        break;
      }

      default: {
        throw new CliUsageError(
          `错误：未知命令 "${parsed.command}"`,
          "运行 bb-browser --help 查看可用命令",
        );
      }
    }
  } catch (error) {
    if (isMcpMode) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`错误：${message}`);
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
