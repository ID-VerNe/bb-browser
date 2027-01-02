/**
 * site 命令 - 管理和运行社区/私有网站适配器
 *
 * 用法：
 *   bb-browser site list                      列出所有可用 site adapter
 *   bb-browser site search <query>            搜索
 *   bb-browser site <name> [args...]          运行（简写）
 *   bb-browser site run <name> [args...]      运行
 *   bb-browser site update                    更新社区 adapter 库
 *
 * Site adapter execution is handled by the daemon. The CLI sends
 * site_list / site_search / site_info / site_run commands to the daemon
 * and formats the output.
 *
 * 目录：
 *   ~/.bb-browser/sites/       私有 adapter（优先）
 *   ~/.bb-browser/bb-sites/    社区 adapter（bb-browser site update 拉取）
 */

import {
  findSite,
  getAllSites,
  matchSiteSearch,
  parseContentBoundary,
  rewrapContentBoundary,
  scanSites,
  unwrapPinixSiteResult,
  type ParsedContentBoundary,
  type Request,
  type Response,
  type SiteMeta,
} from "@bb-browser/shared";
import { getCliLocale, pickLocale, type Locale } from "../i18n.js";
import { sendCommand } from "../client.js";
import {
  CliCommandError,
  CliUsageError,
  cliErrorFromResponseError,
  unwrapCommandResponse,
} from "../cli-errors.js";
import { getDaemonStatus, tryDaemonCommand } from "../daemon-manager.js";
import type { DaemonSendSeam } from "../daemon-command.js";
import { getHistoryDomains } from "../history-sqlite.js";
import { applyJq } from "../jq.js";
import { parseSiteArgs, sliceAfter } from "../site-args.js";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { resolveSiteErrorHint, type SiteBrowserMode } from "../site-errors.js";
import { join } from "node:path";
import { homedir } from "node:os";
import { spawn, spawnSync } from "node:child_process";

const BB_DIR = process.env.BB_BROWSER_HOME || join(homedir(), ".bb-browser");
const LOCAL_SITES_DIR = join(BB_DIR, "sites");
const COMMUNITY_SITES_DIR = join(BB_DIR, "bb-sites");
/** 维护中的社区 adapter 库；上游 `epiral/bb-sites` 已停更（#136） */
const COMMUNITY_REPO = "https://github.com/ID-VerNe/bb-sites.git";
/** 社区 adapter 仓库 owner/repo 短路径（用于 git 迁移与贡献链接） */
const COMMUNITY_REPO_SLUG = "ID-VerNe/bb-sites";
/** 问题追踪仓库（ID-VerNe/bb-sites 已关闭 Issues，adapter 与运行时问题统一报到 bb-browser） */
const ISSUE_REPO_SLUG = "ID-VerNe/bb-browser";
/** 已停更的旧上游：**只有** origin 指向它时才自动迁移，其它 origin 一律不动 */
const LEGACY_COMMUNITY_REPO = "https://github.com/epiral/bb-sites.git";
const LEGACY_COMMUNITY_REPO_SLUG = "epiral/bb-sites";
/** 人读提示里用的短路径（和原来一致） */
const COMMUNITY_SITES_DISPLAY = "~/.bb-browser/bb-sites";

const UNSAFE_GIT_HELPER_PATTERN = /^(?:ext|fd)::/i;

function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

interface SiteMessages {
  invalidRepoControlChars: string;
  invalidRepoEmpty: string;
  invalidRepoLeadingDash: (url: string) => string;
  invalidRepoUnsafeHelper: (url: string) => string;
  adapterReportHint: (name: string) => string;
  detachedHeadError: string;
  siteHintForDomain: (count: number, example: string) => string;
  noAdaptersFound: string;
  installCommunityAdapters: string;
  privateAdaptersDir: (dir: string) => string;
  noPlatformAdapter: (platform: string) => string;
  listAllAdapters: string;
  gitFailedWithDetail: (command: string, code: string | number, detail: string) => string;
  gitFailed: (command: string, code: string | number) => string;
  unrecognizedCommunityRepo: (targetUrl: string) => string;
  originNotLegacy: (legacySlug: string, currentUrl: string) => string;
  updatingCommunityRepo: string;
  sourceSwitched: (previous: string, target: string) => string;
  noOriginPlaceholder: string;
  switchRepoSourceFailed: (message: string) => string;
  updateComplete: string;
  recommendTip: string;
  updateFailed: (message: string) => string;
  cloningCommunityRepo: (repo: string) => string;
  cloneComplete: string;
  cloneFailed: (message: string) => string;
  installedCommunityCount: (count: number) => string;
  starPrompt: string;
  adapterNotFoundEmpty: (name: string) => string;
  adapterNotFoundEmptyHint: string;
  adapterNotFound: (name: string) => string;
  adapterNotFoundRunHint: string;
  infoArgsHeading: string;
  infoArgsNone: string;
  infoArgRequired: string;
  infoArgOptional: string;
  infoExampleHeading: string;
  infoDomainLabel: (domain: string) => string;
  infoDomainUndeclared: string;
  infoStartPathLabel: (startPath: string) => string;
  infoReadOnlyLabel: (readOnly: boolean) => string;
  infoSourceLabel: (source: string) => string;
  infoFileLabel: (filePath: string) => string;
  historyWarnPrefix: (message: string) => string;
  recommendIntro: (days: number) => string;
  recommendAvailableHeading: string;
  recommendAvailableNote: string;
  recommendNoneMatched: string;
  recommendVisitsCommands: (domain: string, visits: number, count: number) => string;
  recommendTry: (example: string) => string;
  recommendMissingHeading: string;
  recommendNone: string;
  recommendVisitsOnly: (domain: string, visits: number) => string;
  recommendAgentTip: string;
  recommendLocalNote: string;
  runFailedFallback: (name: string) => string;
  invalidArgWithDescHint: (desc: string, name: string) => string;
  invalidArgHint: (name: string) => string;
  missingArgHint: string;
  noOutput: string;
  searchQueryRequired: string;
  searchQueryUsage: string;
  infoNameRequired: string;
  infoNameUsage: string;
  runNameRequired: string;
  runNameUsage: string;
  unknownSubcommand: (subCommand: string) => string;
  unknownSubcommandUsage: string;
}

const SITE_MESSAGES: Record<Locale, SiteMessages> = {
  en: {
    invalidRepoControlChars:
      "Invalid community repository URL (BB_SITES_REPO): must not contain control characters or NUL bytes",
    invalidRepoEmpty:
      "Invalid community repository URL (BB_SITES_REPO): URL cannot be empty",
    invalidRepoLeadingDash: (url) =>
      `Invalid community repository URL (BB_SITES_REPO): must not start with "-" (${url})`,
    invalidRepoUnsafeHelper: (url) =>
      `Invalid community repository URL (BB_SITES_REPO): unsafe git remote helper is not allowed (${url})`,
    adapterReportHint: (name) =>
      `If this is an adapter bug, report via: gh issue create --repo ${ISSUE_REPO_SLUG} --title "[${name}] <description>" OR: bb-browser site github/issue-create ${ISSUE_REPO_SLUG} --title "[${name}] <description>"`,
    detachedHeadError:
      "Detached HEAD: cannot determine which branch to update; run git checkout main first",
    siteHintForDomain: (count, example) =>
      `This site has ${count} site adapter${count === 1 ? "" : "s"} to fetch data directly without manual browser automation. Try: ${example}`,
    noAdaptersFound: "No site adapters found.",
    installCommunityAdapters: "  Install community adapters: bb-browser site update",
    privateAdaptersDir: (dir) => `  Private adapter directory: ${dir}`,
    noPlatformAdapter: (platform) => `No adapters found for platform "${platform}".`,
    listAllAdapters: "  List all: bb-browser site list",
    gitFailedWithDetail: (command, code, detail) => `${command} failed (${code}): ${detail}`,
    gitFailed: (command, code) => `${command} failed (${code})`,
    unrecognizedCommunityRepo: (targetUrl) =>
      `Unrecognized community repository URL (${targetUrl}); leaving origin unchanged`,
    originNotLegacy: (legacySlug, currentUrl) =>
      `origin does not point to legacy upstream ${legacySlug} (currently ${currentUrl}); leaving unchanged`,
    updatingCommunityRepo: "Updating community site adapter repository...",
    sourceSwitched: (previous, target) => `  Remote updated: ${previous} → ${target}`,
    noOriginPlaceholder: "(no origin)",
    switchRepoSourceFailed: (message) => `Failed to switch community repository remote: ${message}`,
    updateComplete: "Update complete.",
    recommendTip: "💡 Run bb-browser site recommend to see adapters matching your browsing history",
    updateFailed: (message) => `Update failed: ${message}`,
    cloningCommunityRepo: (repo) => `Cloning community adapter repository: ${repo}`,
    cloneComplete: "Clone complete.",
    cloneFailed: (message) => `Clone failed: ${message}`,
    installedCommunityCount: (count) =>
      `Installed ${count} community adapter${count === 1 ? "" : "s"}.`,
    starPrompt: "⭐ Like bb-browser? → bb-browser star",
    adapterNotFoundEmpty: (name) =>
      `Site adapter "${name}" not found (no site adapters installed)`,
    adapterNotFoundEmptyHint:
      "No site adapters are installed yet. Run 'bb-browser site update' to download the community adapter library.",
    adapterNotFound: (name) => `Site adapter "${name}" not found`,
    adapterNotFoundRunHint:
      "Run 'bb-browser site list' to see installed adapters or 'bb-browser site update' to fetch community adapters.",
    infoArgsHeading: "Arguments:",
    infoArgsNone: "  (none)",
    infoArgRequired: "required",
    infoArgOptional: "optional",
    infoExampleHeading: "Example:",
    infoDomainLabel: (domain) => `Domain: ${domain}`,
    infoDomainUndeclared: "(undeclared)",
    infoStartPathLabel: (startPath) => `Start path: ${startPath}`,
    infoReadOnlyLabel: (readOnly) => `Read-only: ${readOnly ? "yes" : "no"}`,
    infoSourceLabel: (source) => `Source: ${source}`,
    infoFileLabel: (filePath) => `File: ${filePath}`,
    historyWarnPrefix: (message) => `Hint: ${message}`,
    recommendIntro: (days) => `Based on your personal browser history from the last ${days} days:`,
    recommendAvailableHeading: "🎯 Frequently visited sites with matching adapters:",
    recommendAvailableNote:
      "   (Note: recommendations come from your personal browser history; if using a managed window instead of attaching to personal Chrome, sign in once in the managed window or enable Chrome remote debugging to reuse your personal session)",
    recommendNoneMatched: "  (no matching adapters)",
    recommendVisitsCommands: (domain, visits, count) =>
      `  ${domain.padEnd(20)} ${visits} visits    ${count} command${count === 1 ? "" : "s"}`,
    recommendTry: (example) => `    Try: ${example}`,
    recommendMissingHeading: "📋 Frequently visited sites without adapters yet:",
    recommendNone: "  (none)",
    recommendVisitsOnly: (domain, visits) => `  ${domain.padEnd(20)} ${visits} visits`,
    recommendAgentTip:
      '💡 Tell your AI Agent "build a bb-browser site adapter for notion.so" and it can create one automatically.',
    recommendLocalNote: "All analysis runs locally. Use --days 7 to inspect only the last week.",
    runFailedFallback: (name) => `Failed to run site "${name}"`,
    invalidArgWithDescHint: (desc, name) =>
      `Expected ${desc}. Check the argument format with 'bb-browser site info ${name}' and retry.`,
    invalidArgHint: (name) =>
      `Check the argument format with 'bb-browser site info ${name}' and retry.`,
    missingArgHint: "Check the adapter usage and provide all required arguments, then retry.",
    noOutput: "(no output)",
    searchQueryRequired:
      "site search: <query> is required (a blank/whitespace-only query is treated as missing).",
    searchQueryUsage: "  Usage: bb-browser site search <query> [more words...]",
    infoNameRequired: "site info: <name> is required.",
    infoNameUsage: "  Usage: bb-browser site info <name>",
    runNameRequired: "site run: <name> is required.",
    runNameUsage: "  Usage: bb-browser site run <name> [args...]\n  Try: bb-browser site list",
    unknownSubcommand: (subCommand) => `site: unknown subcommand "${subCommand}".`,
    unknownSubcommandUsage:
      "  Available: list, info, recommend, search, run, update\n  Try: bb-browser site --help",
  },
  "zh-CN": {
    invalidRepoControlChars:
      "无效的社区库地址（BB_SITES_REPO）：不能包含控制字符或 NUL 字节",
    invalidRepoEmpty: "无效的社区库地址（BB_SITES_REPO）：地址不能为空",
    invalidRepoLeadingDash: (url) =>
      `无效的社区库地址（BB_SITES_REPO）：不能以 "-" 开头（${url}）`,
    invalidRepoUnsafeHelper: (url) =>
      `无效的社区库地址（BB_SITES_REPO）：禁止使用不安全的 git remote helper（${url}）`,
    adapterReportHint: (name) =>
      `如果是 adapter 问题，请通过以下方式反馈：gh issue create --repo ${ISSUE_REPO_SLUG} --title "[${name}] <description>" 或：bb-browser site github/issue-create ${ISSUE_REPO_SLUG} --title "[${name}] <description>"`,
    detachedHeadError: "Detached HEAD: 无法确定要更新的分支，请先 git checkout main",
    siteHintForDomain: (count, example) =>
      `该网站有 ${count} 个 site adapter 可直接获取数据，无需手动操作浏览器。试试: ${example}`,
    noAdaptersFound: "未找到任何 site adapter。",
    installCommunityAdapters: "  安装社区 adapter: bb-browser site update",
    privateAdaptersDir: (dir) => `  私有 adapter 目录: ${dir}`,
    noPlatformAdapter: (platform) => `未找到平台 "${platform}" 的 adapter。`,
    listAllAdapters: "  查看所有: bb-browser site list",
    gitFailedWithDetail: (command, code, detail) => `${command} 失败 (${code}): ${detail}`,
    gitFailed: (command, code) => `${command} 失败 (${code})`,
    unrecognizedCommunityRepo: (targetUrl) =>
      `社区库地址无法识别（${targetUrl}），保持不动`,
    originNotLegacy: (legacySlug, currentUrl) =>
      `origin 不是旧上游 ${legacySlug}（当前 ${currentUrl}），保持不动`,
    updatingCommunityRepo: "更新社区 site adapter 库...",
    sourceSwitched: (previous, target) => `  源已切换: ${previous} → ${target}`,
    noOriginPlaceholder: "(无 origin)",
    switchRepoSourceFailed: (message) => `切换社区库源失败: ${message}`,
    updateComplete: "更新完成。",
    recommendTip: "💡 运行 bb-browser site recommend 看看哪些和你的浏览习惯匹配",
    updateFailed: (message) => `更新失败: ${message}`,
    cloningCommunityRepo: (repo) => `克隆社区 adapter 库: ${repo}`,
    cloneComplete: "克隆完成。",
    cloneFailed: (message) => `克隆失败: ${message}`,
    installedCommunityCount: (count) => `已安装 ${count} 个社区 adapter。`,
    starPrompt: "⭐ 喜欢 bb-browser？→ bb-browser star",
    adapterNotFoundEmpty: (name) => `未找到 site adapter "${name}"（尚未安装任何 site adapter）`,
    adapterNotFoundEmptyHint:
      "当前尚未安装任何 site adapter。请运行 'bb-browser site update' 下载社区 adapter 库。",
    adapterNotFound: (name) => `未找到 site adapter "${name}"`,
    adapterNotFoundRunHint:
      "运行 'bb-browser site list' 查看已安装的 adapter，或运行 'bb-browser site update' 拉取社区 adapter。",
    infoArgsHeading: "参数：",
    infoArgsNone: "  （无）",
    infoArgRequired: "必填",
    infoArgOptional: "可选",
    infoExampleHeading: "示例：",
    infoDomainLabel: (domain) => `域名：${domain}`,
    infoDomainUndeclared: "（未声明）",
    infoStartPathLabel: (startPath) => `起始路径：${startPath}`,
    infoReadOnlyLabel: (readOnly) => `只读：${readOnly ? "是" : "否"}`,
    infoSourceLabel: (source) => `来源：${source}`,
    infoFileLabel: (filePath) => `文件：${filePath}`,
    historyWarnPrefix: (message) => `提示：${message}`,
    recommendIntro: (days) => `基于你个人浏览器最近 ${days} 天的浏览记录：`,
    recommendAvailableHeading: "🎯 你常访问这些网站，已有对应 adapter：",
    recommendAvailableNote:
      "   （注：推荐来自个人浏览器历史；若当前使用独立托管窗口而非附加个人 Chrome，需要登录的网站需先在托管窗口登录一次，或开启 Chrome 远程调试以复用个人登录态）",
    recommendNoneMatched: "  （暂无匹配的 adapter）",
    recommendVisitsCommands: (domain, visits, count) =>
      `  ${domain.padEnd(20)} ${visits} 次访问    ${count} 个命令`,
    recommendTry: (example) => `    试试: ${example}`,
    recommendMissingHeading: "📋 你常用但还没有 adapter：",
    recommendNone: "  （暂无）",
    recommendVisitsOnly: (domain, visits) => `  ${domain.padEnd(20)} ${visits} 次访问`,
    recommendAgentTip:
      '💡 跟你的 AI Agent 说 "把 notion.so CLI 化"，它就能自动完成。',
    recommendLocalNote: "所有分析纯本地完成。用 --days 7 只看最近一周。",
    runFailedFallback: (name) => `运行 site "${name}" 失败`,
    invalidArgWithDescHint: (desc, name) =>
      `参数格式应为：${desc}。请运行 'bb-browser site info ${name}' 查看参数说明后重试。`,
    invalidArgHint: (name) =>
      `请运行 'bb-browser site info ${name}' 查看参数格式后重试。`,
    missingArgHint: "请查看 adapter 用法并提供所有必填参数后重试。",
    noOutput: "（无输出）",
    searchQueryRequired: "site search：缺少 <query> 参数（纯空白查询视为缺失）。",
    searchQueryUsage: "  用法：bb-browser site search <query> [more words...]",
    infoNameRequired: "site info：缺少 <name> 参数。",
    infoNameUsage: "  用法：bb-browser site info <name>",
    runNameRequired: "site run：缺少 <name> 参数。",
    runNameUsage: "  用法：bb-browser site run <name> [args...]\n  试试：bb-browser site list",
    unknownSubcommand: (subCommand) => `site：未知子命令 "${subCommand}"。`,
    unknownSubcommandUsage:
      "  可用子命令：list, info, recommend, search, run, update\n  试试：bb-browser site --help",
  },
};

function isDetachedHeadError(message: string): boolean {
  return (
    message.includes(SITE_MESSAGES["zh-CN"].detachedHeadError) ||
    message.includes(SITE_MESSAGES.en.detachedHeadError)
  );
}

/**
 * 校验社区库地址（`BB_SITES_REPO` 或显式传入的 targetUrl）。
 *
 * 允许 HTTPS / SSH（`git@host:owner/repo.git`、`ssh://...`）/ 本地路径 / `file://`，
 * 拒绝控制字符与 NUL 字节、前导 `-`（git 选项注入）以及不安全的 git remote helper（`ext::`、`fd::`）。
 */
export function validateCommunityRepoUrl(
  rawUrl: string,
  locale: Locale = getCliLocale(),
): string {
  const m = pickLocale(SITE_MESSAGES, locale);
  if (hasControlCharacters(rawUrl)) {
    throw new Error(m.invalidRepoControlChars);
  }
  const url = rawUrl.trim();
  if (!url) {
    throw new Error(m.invalidRepoEmpty);
  }
  if (url.startsWith("-")) {
    throw new Error(m.invalidRepoLeadingDash(url));
  }
  if (UNSAFE_GIT_HELPER_PATTERN.test(url)) {
    throw new Error(m.invalidRepoUnsafeHelper(url));
  }
  return url;
}

/** 社区库地址：默认维护 fork，`BB_SITES_REPO` 可覆盖到企业镜像 / 自建源 */
export function getCommunityRepo(
  env: NodeJS.ProcessEnv = process.env,
  locale: Locale = getCliLocale(),
): string {
  const raw = env.BB_SITES_REPO;
  if (raw === undefined) return COMMUNITY_REPO;
  if (hasControlCharacters(raw)) {
    return validateCommunityRepoUrl(raw, locale);
  }
  const trimmed = raw.trim();
  if (!trimmed) return COMMUNITY_REPO;
  return validateCommunityRepoUrl(trimmed, locale);
}

/** adapter 报错时给出的 issue 提交方式（指向开启 Issues 的 bb-browser 仓库） */
export function getAdapterReportHint(
  name: string,
  locale: Locale = getCliLocale(),
): string {
  return pickLocale(SITE_MESSAGES, locale).adapterReportHint(name);
}

export interface SiteOptions extends DaemonSendSeam {
  days?: number;
  jq?: string;
  rawEnvelope?: boolean;
  locale?: Locale;
  /** 原始 argv（不含 node 与脚本路径）。全局 parseArgs 会丢弃未识别的 --flag，adapter 参数必须从这里取 */
  rawArgs?: string[];
  /** Test seams — production uses local catalog loaders and daemon client. */
  loadSites?: () => Promise<SiteMeta[]>;
  lookupSite?: (name: string) => Promise<SiteMeta | null>;
  getStatus?: () => Promise<Record<string, unknown> | null>;
}

/**
 * Shared JSON / `--jq` / text output helper for all `site` subcommands.
 * When `--jq` is provided, filters `data` directly; when `--json` is provided,
 * prints either `{ result: data }` (`envelope: true`, used by `site run`) or
 * top-level JSON (`envelope: false`, used by catalog/meta subcommands).
 */
function emitSiteOutput(
  data: unknown,
  options: SiteOptions,
  renderText: () => void,
  {
    envelope = false,
    boundary,
  }: { envelope?: boolean; boundary?: ParsedContentBoundary | null } = {},
): void {
  if (options.jq) {
    const expr = normalizeSiteJqExpr(data, options.jq);
    const results = applyJq(data, expr);
    if (boundary) {
      if (results.length > 0) {
        const lines = results.map((r) => (typeof r === "string" ? r : JSON.stringify(r)));
        console.log(rewrapContentBoundary(lines.join("\n"), boundary));
      }
      return;
    }
    for (const r of results) {
      console.log(typeof r === "string" ? r : JSON.stringify(r));
    }
    return;
  }

  if (options.json) {
    if (envelope) {
      const payload = boundary
        ? {
            result: data,
            contentBoundary: {
              nonce: boundary.nonce,
              ...(boundary.type !== undefined ? { type: boundary.type } : {}),
              ...(boundary.origin !== undefined ? { origin: boundary.origin } : {}),
            },
          }
        : { result: data };
      console.log(JSON.stringify(payload));
    } else {
      console.log(JSON.stringify(data, null, 2));
    }
    return;
  }

  renderText();
}

async function resolveActiveBrowserMode(options: SiteOptions): Promise<SiteBrowserMode> {
  try {
    const status = await (options.getStatus ?? getDaemonStatus)();
    const ownership = (status?.chrome as { ownership?: string } | null | undefined)?.ownership;
    if (ownership === "external") return "personal";
    if (ownership === "child" || ownership === "detached") return "managed";
  } catch {
    // Fall back to generic browser wording if daemon status cannot be queried.
  }
  return "unknown";
}

/**
 * Normalize `--jq` expressions for site results.
 * Only strip a legacy leading `.data.` prefix when the payload itself does NOT
 * contain an own `data` property (e.g. unwrapped results vs. `--raw-envelope`
 * carriers or payloads with their own `data` key).
 */
export function normalizeSiteJqExpr(parsed: unknown, jqExpr: string): string {
  if (
    jqExpr.startsWith(".data.") &&
    (parsed === null ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      !Object.hasOwn(parsed as Record<string, unknown>, "data"))
  ) {
    return jqExpr.replace(/^\.data\./, ".");
  }
  return jqExpr;
}

interface HistoryDomain {
  domain: string;
  visits: number;
}

interface SiteRecommendation {
  domain: string;
  visits: number;
  adapterCount: number;
  adapters: Array<{
    name: string;
    description: string;
    example: string;
  }>;
}
export interface SiteHintOptions {
  /** Override daemon query transport (tests). */
  queryDaemon?: (request: Request) => Promise<Response | null>;
  /** Override local async catalog loader fallback (tests). */
  loadLocalSites?: () => Promise<SiteMeta[]>;
  locale?: Locale;
}

/**
 * 根据 URL 检查是否有对应的 site adapter，返回提示文本
 * 优先查询运行中的 daemon 内存缓存，daemon 不可用时回退到共享异步加载器。
 */
export async function getSiteHintForDomain(
  url: string,
  options: SiteHintOptions = {},
): Promise<string | null> {
  const m = pickLocale(SITE_MESSAGES, options.locale);
  let hostname: string;
  try {
    hostname = new URL(url).hostname;
  } catch {
    return null;
  }
  if (!hostname) return null;

  const queryDaemon = options.queryDaemon ?? tryDaemonCommand;
  try {
    const listResp = await queryDaemon({ method: "site_list" } as Request);
    const daemonSites = (listResp?.result as { sites?: Array<{ name: string; domain?: string }> } | undefined)?.sites;
    if (Array.isArray(daemonSites)) {
      const matched = daemonSites.filter(
        (s) => s.domain && (hostname === s.domain || hostname.endsWith("." + s.domain)),
      );
      if (matched.length === 0) return null;
      let example = `bb-browser site ${matched[0].name}`;
      const infoResp = await queryDaemon({
        method: "site_info",
        siteName: matched[0].name,
      } as Request);
      const infoExample = (infoResp?.result as { example?: string } | undefined)?.example;
      if (typeof infoExample === "string" && infoExample.length > 0) {
        example = infoExample;
      }
      return m.siteHintForDomain(matched.length, example);
    }
  } catch {
    // Fall back to shared async catalog loader below.
  }

  try {
    const sites = options.loadLocalSites ? await options.loadLocalSites() : await getAllSites();
    const matched = sites.filter(
      (s) => s.domain && (hostname === s.domain || hostname.endsWith("." + s.domain)),
    );
    if (matched.length === 0) return null;
    const names = matched.map((s) => s.name);
    const example = matched[0].example || `bb-browser site ${names[0]}`;
    return m.siteHintForDomain(names.length, example);
  } catch {
    return null;
  }
}

/**
 * Find a site adapter JS file locally by name.
 * Uses direct file lookup before falling back to a full async scan.
 */
export async function findLocalSiteFile(
  name: string,
  dirs?: { localDir?: string; communityDir?: string },
): Promise<string | null> {
  const site = await findSite(name, dirs);
  return site?.filePath ?? null;
}
// ── 子命令 ──────────────────────────────────────────────────────

async function isCatalogEmpty(options: SiteOptions): Promise<boolean> {
  const allSites = await (options.loadSites ?? getAllSites)();
  return allSites.length === 0;
}

function hasHelpFlag(tokens: string[]): boolean {
  for (const token of tokens) {
    if (token === "--") return false;
    if (token === "--help" || token === "-h") return true;
  }
  return false;
}

async function siteList(options: SiteOptions, platformFilter?: string): Promise<void> {
  const m = pickLocale(SITE_MESSAGES, options.locale);
  const allSites = await (options.loadSites ?? getAllSites)();
  const normalizedPlatform = platformFilter?.trim().toLowerCase();
  const filteredSites = normalizedPlatform
    ? allSites.filter((s) => s.name.split("/")[0].toLowerCase() === normalizedPlatform)
    : allSites;
  const sites = filteredSites.map((s) => ({
    name: s.name,
    description: s.description,
    domain: s.domain,
    source: s.source,
  }));

  emitSiteOutput(sites, options, () => {
    if (allSites.length === 0) {
      console.log(m.noAdaptersFound);
      console.log(m.installCommunityAdapters);
      console.log(m.privateAdaptersDir(LOCAL_SITES_DIR));
      return;
    }

    if (sites.length === 0) {
      console.log(m.noPlatformAdapter(platformFilter ?? ""));
      console.log(m.listAllAdapters);
      return;
    }

    const groups = new Map<string, typeof sites>();
    for (const s of sites) {
      const platform = s.name.split("/")[0];
      if (!groups.has(platform)) groups.set(platform, []);
      groups.get(platform)!.push(s);
    }

    for (const [platform, items] of groups) {
      console.log(`\n${platform}/`);
      for (const s of items) {
        const cmd = s.name.split("/").slice(1).join("/");
        const src = s.source === "local" ? " (local)" : "";
        const desc = s.description ? ` - ${s.description}` : "";
        console.log(`  ${cmd.padEnd(20)}${desc}${src}`);
      }
    }
    console.log();
  });
}

const SITE_SEARCH_MESSAGES: Record<
  Locale,
  { noMatch: (query: string) => string; listAll: string; emptyCatalog: string; runUpdate: string }
> = {
  en: {
    noMatch: (query) => `No adapter matched "${query}".`,
    listAll: "  List all: bb-browser site list",
    emptyCatalog: "No site adapters installed yet.",
    runUpdate: "  Install community adapters: bb-browser site update",
  },
  "zh-CN": {
    noMatch: (query) => `未找到匹配 "${query}" 的 adapter。`,
    listAll: "  查看所有: bb-browser site list",
    emptyCatalog: "未找到任何 site adapter。",
    runUpdate: "  安装社区 adapter: bb-browser site update",
  },
};

async function siteSearch(query: string, options: SiteOptions): Promise<void> {
  const locale = options.locale ?? getCliLocale();
  const messages = SITE_SEARCH_MESSAGES[locale];
  const allSites = await (options.loadSites ?? getAllSites)();
  // Tokenized AND matching over name/description/domain and argument
  // keys/descriptions (#299); order-independent and case-insensitive.
  const matches = allSites
    .filter((s) => matchSiteSearch(s, query))
    .map((s) => ({
      name: s.name,
      description: s.description,
      domain: s.domain,
      source: s.source,
    }));

  emitSiteOutput(matches, options, () => {
    if (allSites.length === 0) {
      console.log(messages.emptyCatalog);
      console.log(messages.runUpdate);
      return;
    }

    if (matches.length === 0) {
      console.log(messages.noMatch(query));
      console.log(messages.listAll);
      return;
    }

    for (const s of matches) {
      const src = s.source === "local" ? " (local)" : "";
      console.log(`${s.name.padEnd(24)} ${s.description}${src}`);
    }
  });
}

/** 把 git argv 拼成可读也可直接执行的一行命令 */
function formatGitCommand(args: string[]): string {
  return `git ${args.join(" ")}`;
}

/** `site update` 首次克隆社区 adapter 库要执行的 git argv（带 `--` 防止选项注入） */
export function getSiteUpdateCloneArgs(repo: string, targetDir: string): string[] {
  return ["clone", "--", validateCommunityRepoUrl(repo), targetDir];
}

/**
 * `site update` 更新社区 adapter 库要执行的 git argv。
 *
 * 不用 `git pull --ff-only`：pull 会按 `FETCH_HEAD` 推导合并目标，该文件一旦
 * 出现重复/多个可合并条目，git 就报 `fatal: Cannot fast-forward to multiple
 * branches.`（#120）。显式 fetch + merge 指定 `origin/<branch>`，不依赖
 * `FETCH_HEAD`。
 */
export function getSiteUpdatePullCommands(branch: string): { fetch: string[]; merge: string[] } {
  return {
    fetch: ["fetch", "origin", branch],
    merge: ["merge", "--ff-only", `origin/${branch}`],
  };
}

/** 解析 `git rev-parse --abbrev-ref HEAD` 的输出；detached（`HEAD`）或空时报错 */
export function parseSiteUpdateBranch(
  stdout: string,
  locale: Locale = getCliLocale(),
): string {
  const branch = stdout.trim();
  if (!branch || branch === "HEAD") {
    throw new Error(pickLocale(SITE_MESSAGES, locale).detachedHeadError);
  }
  return branch;
}

/** 同步跑一条 git 命令；失败时抛出带真实 argv 的错误 */
function runGitSync(
  args: string[],
  cwd: string,
  locale: Locale = getCliLocale(),
): string {
  const m = pickLocale(SITE_MESSAGES, locale);
  const result = spawnSync("git", args, { cwd, encoding: "utf-8", stdio: "pipe" });
  const command = formatGitCommand(args);
  if (result.error) {
    throw new Error(`${command}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim();
    const code = result.status ?? result.signal ?? "unknown";
    throw new Error(
      detail ? m.gitFailedWithDetail(command, code, detail) : m.gitFailed(command, code),
    );
  }
  return result.stdout ?? "";
}

// ── 并发防护 ────────────────────────────────────────────────────
//
// 后台刷新（其它 site 子命令结束后）与前台 `site update` 可能同时操作同一个
// `.git`，偶发 `cannot lock ref` / `index.lock` 冲突。前台对这类冲突等一会儿重试
// 一次即可；合并目标始终用显式 `origin/<branch>`，不再依赖可能被写坏的 FETCH_HEAD。

/** 前台 git 锁冲突的重试间隔 */
export const GIT_LOCK_RETRY_DELAY_MS = 300;

/** 是否是本地 git 锁冲突（并发 git 抢 ref / index.lock），值得重试一次 */
export function isGitLockConflict(message: string): boolean {
  return /cannot lock ref|unable to create .*\.lock|another git process seems to be running/i.test(message);
}

export interface GitRunDeps {
  run?: (args: string[], cwd: string) => string;
  sleep?: (ms: number) => void;
}

/** 同步 sleep（CLI 场景没有可 await 的上下文） */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** 跑一条 git 命令；本地锁冲突时等 300ms 重试一次，仍失败才抛错（错误带真实 argv） */
export function runGitWithLockRetry(
  args: string[],
  cwd: string,
  deps: GitRunDeps = {},
): string {
  const run = deps.run ?? runGitSync;
  const sleep = deps.sleep ?? sleepSync;
  try {
    return run(args, cwd);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (!isGitLockConflict(message)) throw e;
    sleep(GIT_LOCK_RETRY_DELAY_MS);
    return run(args, cwd);
  }
}

// ── 社区库源迁移（#136）─────────────────────────────────────────
//
// 早期 `site update` 的源是已停更的 `epiral/bb-sites`，用户本机
// `~/.bb-browser/bb-sites` 的 origin 仍指向它，fetch 永远拿不到维护 fork 的修复。
// update 前先把 origin 对齐到 COMMUNITY_REPO。比较时把 SSH / HTTPS 归一化到同一
// 个 `host/owner/repo`，否则每次 update 都会白跑一次 set-url。

/** 本地路径 / 裸仓库归一化（去掉 `.git` 与尾斜杠，统一小写与分隔符） */
function normalizeLocalPath(path: string): string | null {
  let clean = path.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  clean = clean.replace(/\.git$/i, "").replace(/\/+$/, "");
  return clean ? `local:${clean.toLowerCase()}` : null;
}

/** forge 远程归一化成 `host/owner/repo`（剥 userinfo、端口保留在 host 里） */
function normalizeForgeUrl(remote: string): string | null {
  const at = remote.indexOf("@");
  const withoutUser = at >= 0 ? remote.slice(at + 1) : remote;
  const slash = withoutUser.indexOf("/");
  if (slash <= 0) return null;
  const host = withoutUser.slice(0, slash).trim().toLowerCase();
  let repoPath = withoutUser.slice(slash + 1).replace(/^\/+/, "").replace(/\/+$/, "");
  repoPath = repoPath.replace(/\.git$/i, "").replace(/\/+$/, "");
  if (!host || !repoPath) return null;
  return `${host}/${repoPath.toLowerCase()}`;
}

/**
 * git remote 地址归一化，用于判断「是否已经指向维护 fork」。
 *
 * - `https://github.com/ID-VerNe/bb-sites.git`、`git@github.com:ID-VerNe/bb-sites`、
 *   `ssh://git@github.com/ID-VerNe/bb-sites` 都归一化成 `github.com/id-verne/bb-sites`；
 * - 本地路径 / `file://` 裸仓库归一化成 `local:<path>`（测试用的临时仓库就是这种）；
 * - 空串或无法识别返回 null。
 */
export function normalizeGitRemoteUrl(url: string): string | null {
  const raw = url.trim();
  if (!raw) return null;

  const schemeMatch = raw.match(/^([a-z][a-z0-9+.-]*):\/\//i);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    const rest = raw.slice(schemeMatch[0].length);
    return scheme === "file" ? normalizeLocalPath(rest) : normalizeForgeUrl(rest);
  }

  // scp 风格：`git@github.com:owner/repo.git`（单字母 host 视为 Windows 盘符）
  const scp = raw.match(/^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/);
  if (scp && !/^[A-Za-z]$/.test(scp[1])) {
    return normalizeForgeUrl(`${scp[1]}/${scp[2]}`);
  }

  return normalizeLocalPath(raw);
}

/**
 * `site update` 要不要改 origin：**只有旧上游**才迁移。
 *
 * 用户自己的 fork、企业镜像、`ssh://host:22/...` 这类 origin 一律保持不动，
 * 只在输出里给一条提示——否则会把别人的仓库改写成维护 fork（#143 评审）。
 */
export type RemoteMigrationStatus = "already-target" | "legacy" | "missing-origin" | "other";

export interface RemoteMigrationDecision {
  status: RemoteMigrationStatus;
  /** 要执行的 git argv；null 表示 origin 保持不动 */
  args: string[] | null;
  /** 保持不动时给用户看的提示（status 为 other 时才有） */
  hint?: string;
}

export function planRemoteMigration(
  currentRemoteUrl: string,
  targetUrl: string = getCommunityRepo(),
  legacyUrl: string = LEGACY_COMMUNITY_REPO,
  locale: Locale = getCliLocale(),
): RemoteMigrationDecision {
  const m = pickLocale(SITE_MESSAGES, locale);
  const target = normalizeGitRemoteUrl(targetUrl);
  const current = normalizeGitRemoteUrl(currentRemoteUrl);

  if (!target) {
    return {
      status: "other",
      args: null,
      hint: m.unrecognizedCommunityRepo(targetUrl),
    };
  }
  if (current === target) return { status: "already-target", args: null };

  if (!currentRemoteUrl.trim()) {
    // 目录里有 .git 却没有 origin（不是 clone 出来的库）：补一个，否则 fetch 必然失败
    return { status: "missing-origin", args: ["remote", "add", "origin", targetUrl] };
  }
  if (current !== normalizeGitRemoteUrl(legacyUrl)) {
    return {
      status: "other",
      args: null,
      hint: m.originNotLegacy(LEGACY_COMMUNITY_REPO_SLUG, currentRemoteUrl.trim()),
    };
  }
  return { status: "legacy", args: ["remote", "set-url", "origin", targetUrl] };
}

/** origin 迁移失败：保留真正执行的 argv，供「手动修复」提示复用（无 origin 时是 add） */
export class CommunityRepoMigrationError extends Error {
  readonly args: string[];

  constructor(message: string, args: string[]) {
    super(message);
    this.name = "CommunityRepoMigrationError";
    this.args = args;
  }
}

export interface RemoteMigrationResult {
  /** 是否真的改了 origin */
  migrated: boolean;
  /** 迁移前的 origin（读不到时为 null） */
  previous: string | null;
  /** 执行过的 git argv（失败时错误里也有真实 argv） */
  commands: string[][];
  /** 没迁移时的提示（origin 不是旧上游） */
  hint?: string;
}

export interface MigrateRemoteOptions extends GitRunDeps {
  /** 目标地址，默认 `BB_SITES_REPO` 或维护 fork */
  targetUrl?: string;
  /** 旧上游地址，默认 `epiral/bb-sites`（测试用临时仓库可覆盖） */
  legacyUrl?: string;
  locale?: Locale;
}

/**
 * 把社区库的 `origin` 从旧上游迁到维护 fork。
 *
 * - 已经指向目标（含 SSH 形式）或指向别的仓库：不做任何事；
 * - 旧上游 `epiral/bb-sites`：`git remote set-url origin <target>`；
 * - 没有 origin：`git remote add origin <target>`；
 * - git 失败时抛 `CommunityRepoMigrationError`，错误里带真实 argv。
 */
export function migrateCommunitySitesRemote(
  dir: string,
  options: MigrateRemoteOptions = {},
): RemoteMigrationResult {
  const locale = options.locale ?? getCliLocale();
  const run = options.run ?? ((args: string[], cwd: string) => runGitSync(args, cwd, locale));

  let previous: string | null = null;
  try {
    previous = run(["remote", "get-url", "origin"], dir).trim();
  } catch {
    // 读不到 origin（目录损坏 / 不是 clone）：按「没有 origin」处理，走 add 并让错误带 argv
    previous = null;
  }

  const targetUrl = options.targetUrl !== undefined
    ? validateCommunityRepoUrl(options.targetUrl, locale)
    : getCommunityRepo(process.env, locale);

  const decision = planRemoteMigration(
    previous ?? "",
    targetUrl,
    options.legacyUrl ?? LEGACY_COMMUNITY_REPO,
    locale,
  );
  if (!decision.args) {
    return {
      migrated: false,
      previous,
      commands: [],
      ...(decision.hint ? { hint: decision.hint } : {}),
    };
  }

  try {
    runGitWithLockRetry(decision.args, dir, options);
  } catch (e) {
    throw new CommunityRepoMigrationError(
      e instanceof Error ? e.message : String(e),
      decision.args,
    );
  }
  return { migrated: true, previous, commands: [decision.args] };
}

/** `site update --json` 里回报的源迁移结果 */
export function formatSourceMigration(result: RemoteMigrationResult): {
  migrated: boolean;
  previous: string | null;
  hint?: string;
} {
  return {
    migrated: result.migrated,
    previous: result.previous,
    ...(result.hint ? { hint: result.hint } : {}),
  };
}

// ── 社区库更新（前台）───────────────────────────────────────────

export interface CommunitySitesUpdateResult {
  branch: string;
  commands: { fetch: string[]; merge: string[] };
}

/**
 * 更新社区 adapter 库：`rev-parse` → `fetch origin <branch>` → `merge --ff-only
 * origin/<branch>`。合并目标显式指定，不依赖 `.git/FETCH_HEAD`（#120）。
 */
export function runCommunitySitesUpdate(
  dir: string = COMMUNITY_SITES_DIR,
  locale: Locale = getCliLocale(),
): CommunitySitesUpdateResult {
  const branch = parseSiteUpdateBranch(
    runGitSync(["rev-parse", "--abbrev-ref", "HEAD"], dir, locale),
    locale,
  );
  const commands = getSiteUpdatePullCommands(branch);
  const run = (args: string[], cwd: string) => runGitSync(args, cwd, locale);
  runGitWithLockRetry(commands.fetch, dir, { run });
  runGitWithLockRetry(commands.merge, dir, { run });
  touchSilentUpdateStamp(dir, Date.now());
  return { branch, commands };
}

// ── 社区库更新（后台静默）────────────────────────────────────────

/** 后台静默更新冷却窗口（15 分钟），避免频繁起 git 进程与锁争用 */
export const SILENT_UPDATE_COOLDOWN_MS = 15 * 60 * 1000;
const SILENT_UPDATE_STAMP_FILE = ".bb-last-silent-update";

/** `site update` 已经在当前进程里更新过，不需要再跑后台更新 */
export function shouldSilentUpdate(subCommand: string | undefined): boolean {
  return subCommand !== "update";
}

/**
 * 后台更新的 git argv：带上显式 refspec `origin <branch>`。
 *
 * 即使它与前台并发、把 `FETCH_HEAD` 写坏而静默失败，也不会影响前台——前台只认
 * `origin/<branch>`。裸 `git pull` 在并发下会 `Cannot fast-forward to multiple
 * branches`（#120），这里不再使用。
 */
export function getSilentUpdatePullArgs(branch: string): string[] {
  return ["pull", "--ff-only", "origin", branch];
}

type SpawnFn = (
  command: string,
  args: string[],
  options: { cwd: string; stdio: "ignore"; detached: boolean },
) => { unref: () => void };

const defaultSpawn: SpawnFn = (command, args, options) => spawn(command, args, options);

export interface SilentUpdateDeps {
  /** 仓库目录，默认 ~/.bb-browser/bb-sites */
  dir?: string;
  /** 解析当前分支（直接读 .git/HEAD，不联网也不起子进程）；返回 null 表示跳过 */
  resolveBranch?: (dir: string) => string | null;
  spawn?: SpawnFn;
  /** 静默更新冷却窗口（毫秒），默认 SILENT_UPDATE_COOLDOWN_MS */
  cooldownMs?: number;
  /** 当前时间戳（毫秒），默认 Date.now */
  now?: () => number;
}

/**
 * 直接读取 `.git/HEAD` 获取当前分支，避免每次命令退出都同步 spawn `git rev-parse`。
 * detached HEAD、gitdir 指针文件或文件不可读时返回 null。
 */
export function resolveCommunitySitesBranch(dir: string): string | null {
  try {
    const content = readFileSync(join(dir, ".git", "HEAD"), "utf8").trim();
    const prefix = "ref: refs/heads/";
    if (!content.startsWith(prefix)) return null;
    const branch = content.slice(prefix.length).trim();
    return branch || null;
  } catch {
    return null;
  }
}

function touchSilentUpdateStamp(dir: string, nowMs: number): void {
  try {
    writeFileSync(join(dir, ".git", SILENT_UPDATE_STAMP_FILE), `${nowMs}\n`, "utf8");
  } catch {
    // Ignore write errors on read-only filesystems so user commands never fail.
  }
}

function isWithinSilentUpdateCooldown(dir: string, cooldownMs: number, nowMs: number): boolean {
  if (cooldownMs <= 0) return false;
  const stampPath = join(dir, ".git", SILENT_UPDATE_STAMP_FILE);
  try {
    const raw = readFileSync(stampPath, "utf8").trim();
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return nowMs - parsed < cooldownMs;
    }
    const mtimeMs = statSync(stampPath).mtimeMs;
    return nowMs - mtimeMs < cooldownMs;
  } catch {
    return false;
  }
}

/**
 * 后台静默更新社区 adapter：detached 子进程跑 `git pull --ff-only origin <branch>`，
 * 立刻 unref 返回，绝不让 CLI 等网络。返回是否真的启动了子进程。
 */
export function startSilentUpdate(
  subCommand: string | undefined,
  deps: SilentUpdateDeps = {},
): boolean {
  if (!shouldSilentUpdate(subCommand)) return false;

  const dir = deps.dir ?? COMMUNITY_SITES_DIR;
  if (!existsSync(join(dir, ".git"))) return false;
  if (existsSync(join(dir, ".git", "index.lock"))) return false;

  const nowMs = (deps.now ?? Date.now)();
  const cooldownMs = deps.cooldownMs ?? SILENT_UPDATE_COOLDOWN_MS;
  if (isWithinSilentUpdateCooldown(dir, cooldownMs, nowMs)) return false;

  const branch = (deps.resolveBranch ?? resolveCommunitySitesBranch)(dir);
  if (!branch) return false;

  touchSilentUpdateStamp(dir, nowMs);

  const child = (deps.spawn ?? defaultSpawn)("git", getSilentUpdatePullArgs(branch), {
    cwd: dir,
    stdio: "ignore",
    detached: true,
  });
  child.unref();
  return true;
}

async function siteUpdate(options: SiteOptions = {}): Promise<void> {
  const locale = options.locale ?? getCliLocale();
  const m = pickLocale(SITE_MESSAGES, locale);
  const updateMode = existsSync(join(COMMUNITY_SITES_DIR, ".git")) ? "pull" : "clone";
  let communityRepo: string;
  try {
    communityRepo = getCommunityRepo(process.env, locale);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    throw new CliCommandError(message, { updateMode }, { cause: e });
  }
  mkdirSync(BB_DIR, { recursive: true });
  let sourceMigration: RemoteMigrationResult | null = null;

  if (updateMode === "pull") {
    if (!options.json) {
      console.log(m.updatingCommunityRepo);
    }
    // 只有 origin 还是旧上游 epiral/bb-sites 时才迁移；用户自有 fork / 镜像保持不动（#136）
    try {
      sourceMigration = migrateCommunitySitesRemote(COMMUNITY_SITES_DIR, {
        targetUrl: communityRepo,
        locale,
      });
      if (!options.json) {
        if (sourceMigration.migrated) {
          console.log(
            m.sourceSwitched(sourceMigration.previous || m.noOriginPlaceholder, communityRepo),
          );
        } else if (sourceMigration.hint) {
          console.log(`  ${sourceMigration.hint}`);
        }
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      // 复用真正执行的 argv（旧上游是 set-url，缺 origin 时是 add）
      const migrationArgs = e instanceof CommunityRepoMigrationError
        ? e.args
        : ["remote", "set-url", "origin", communityRepo];
      const action = `cd ${COMMUNITY_SITES_DISPLAY} && ${formatGitCommand(migrationArgs)}`;
      throw new CliCommandError(m.switchRepoSourceFailed(message), { action, updateMode }, { cause: e });
    }
    // 默认给 main 的两条命令：detached HEAD 时 action 仍是可执行的修复步骤
    let commands = getSiteUpdatePullCommands("main");
    try {
      commands = runCommunitySitesUpdate(COMMUNITY_SITES_DIR, locale).commands;
      if (!options.json) {
        console.log(m.updateComplete);
        console.log("");
        console.log(m.recommendTip);
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const steps = `${formatGitCommand(commands.fetch)} && ${formatGitCommand(commands.merge)}`;
      // detached HEAD 时先切回分支，否则 ff 只会推进游离头
      const action = isDetachedHeadError(message)
        ? `cd ${COMMUNITY_SITES_DISPLAY} && git checkout main && ${steps}`
        : `cd ${COMMUNITY_SITES_DISPLAY} && ${steps}`;
      throw new CliCommandError(m.updateFailed(message), { action, updateMode }, { cause: e });
    }
  } else {
    if (!options.json) {
      console.log(m.cloningCommunityRepo(communityRepo));
    }
    const cloneArgs = getSiteUpdateCloneArgs(communityRepo, COMMUNITY_SITES_DIR);
    try {
      runGitSync(cloneArgs, BB_DIR, locale);
      touchSilentUpdateStamp(COMMUNITY_SITES_DIR, Date.now());
      if (!options.json) {
        console.log(m.cloneComplete);
        console.log("");
        console.log(m.recommendTip);
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const manualAction = formatGitCommand(["clone", "--", communityRepo, COMMUNITY_SITES_DISPLAY]);
      throw new CliCommandError(m.cloneFailed(message), { action: manualAction, updateMode }, { cause: e });
    }
  }

  const sites = await scanSites(COMMUNITY_SITES_DIR, "community");
  const updatePayload = {
    success: true,
    updateMode,
    communityRepo,
    communityDir: COMMUNITY_SITES_DIR,
    siteCount: sites.length,
    ...(sourceMigration ? { sourceMigration: formatSourceMigration(sourceMigration) } : {}),
  };

  emitSiteOutput(updatePayload, options, () => {
    console.log(m.installedCommunityCount(sites.length));
    console.log(m.starPrompt);
  });
}

async function siteInfo(name: string, options: SiteOptions): Promise<void> {
  const locale = options.locale ?? getCliLocale();
  const m = pickLocale(SITE_MESSAGES, locale);
  const site = await (options.lookupSite ?? findSite)(name);

  if (!site) {
    if (await isCatalogEmpty(options)) {
      throw new CliCommandError(m.adapterNotFoundEmpty(name), {
        hint: m.adapterNotFoundEmptyHint,
        action: "bb-browser site update",
      });
    }
    throw new CliCommandError(m.adapterNotFound(name), {
      action: "bb-browser site list",
    });
  }

  const payload = {
    name: site.name,
    description: site.description,
    domain: site.domain,
    ...(site.startPath !== undefined ? { startPath: site.startPath } : {}),
    args: site.args,
    example: site.example,
    readOnly: site.readOnly,
    source: site.source,
    filePath: site.filePath,
  };

  emitSiteOutput(payload, options, () => {
    console.log(`${site.name} — ${site.description}`);
    console.log();
    console.log(m.infoArgsHeading);

    const argEntries = Object.entries(site.args || {});
    if (argEntries.length === 0) {
      console.log(m.infoArgsNone);
    } else {
      for (const [argName, argDef] of argEntries) {
        const requiredText = argDef.required ? m.infoArgRequired : m.infoArgOptional;
        const description = argDef.description || "";
        const patternText = argDef.pattern ? ` [pattern: ${argDef.pattern}]` : "";
        console.log(`  ${argName} (${requiredText})    ${description}${patternText}`.trimEnd());
      }
    }

    console.log();
    console.log(m.infoExampleHeading);
    console.log(`  ${site.example || `bb-browser site ${name}`}`);
    console.log();
    console.log(m.infoDomainLabel(site.domain || m.infoDomainUndeclared));
    if (site.startPath) {
      console.log(m.infoStartPathLabel(site.startPath));
    }
    console.log(m.infoReadOnlyLabel(Boolean(site.readOnly)));
    console.log(m.infoSourceLabel(site.source));
    console.log(m.infoFileLabel(site.filePath));
  });
}

async function siteRecommend(options: SiteOptions): Promise<void> {
  const locale = options.locale ?? getCliLocale();
  const m = pickLocale(SITE_MESSAGES, locale);
  const days = options.days ?? 30;
  const sites = await (options.loadSites ?? getAllSites)();
  if (sites.length === 0 && !options.json && !options.jq) {
    console.log(m.noAdaptersFound);
    console.log(m.installCommunityAdapters);
    console.log(m.privateAdaptersDir(LOCAL_SITES_DIR));
    return;
  }

  const historyDomains: HistoryDomain[] = getHistoryDomains(days, {
    onError: (info) => {
      // 未找到 History 文件时 runHistoryQuery 静默返回空数组，不会进入这里。
      console.warn(m.historyWarnPrefix(info.message));
    },
  });
  const sitesByDomain = new Map<string, SiteMeta[]>();

  for (const site of sites) {
    if (!site.domain) continue;
    const domain = site.domain.toLowerCase();
    const existing = sitesByDomain.get(domain) || [];
    existing.push(site);
    sitesByDomain.set(domain, existing);
  }

  const available: SiteRecommendation[] = [];
  const notAvailable: HistoryDomain[] = [];

  for (const item of historyDomains) {
    const adapters = sitesByDomain.get(item.domain.toLowerCase());
    if (adapters && adapters.length > 0) {
      const sortedAdapters = [...adapters].sort((a, b) => a.name.localeCompare(b.name));
      available.push({
        domain: item.domain,
        visits: item.visits,
        adapterCount: sortedAdapters.length,
        adapters: sortedAdapters.map((site) => ({
          name: site.name,
          description: site.description,
          example: site.example || `bb-browser site ${site.name}`,
        })),
      });
    } else if (item.visits >= 5 && item.domain && !item.domain.includes('localhost') && item.domain.includes('.')) {
      notAvailable.push(item);
    }
  }

  const jsonData = {
    days,
    available,
    not_available: notAvailable,
  };

  emitSiteOutput(jsonData, options, () => {
    console.log(m.recommendIntro(days));
    console.log();

    console.log(m.recommendAvailableHeading);
    console.log(m.recommendAvailableNote);
    console.log();
    if (available.length === 0) {
      console.log(m.recommendNoneMatched);
    } else {
      for (const item of available) {
        console.log(m.recommendVisitsCommands(item.domain, item.visits, item.adapterCount));
        console.log(m.recommendTry(item.adapters[0]?.example || `bb-browser site ${item.adapters[0]?.name || ""}`));
        console.log();
      }
    }

    console.log(m.recommendMissingHeading);
    console.log();
    if (notAvailable.length === 0) {
      console.log(m.recommendNone);
    } else {
      for (const item of notAvailable) {
        console.log(m.recommendVisitsOnly(item.domain, item.visits));
      }
    }

    console.log();
    console.log(m.recommendAgentTip);
    console.log();
    console.log(m.recommendLocalNote);
  });
}

async function siteRun(
  name: string,
  args: string[],
  options: SiteOptions
): Promise<void> {
  const locale = options.locale ?? getCliLocale();
  const m = pickLocale(SITE_MESSAGES, locale);
  const lookup = options.lookupSite ?? findSite;
  const site = await lookup(name);

  if (!site) {
    if (await isCatalogEmpty(options)) {
      throw new CliCommandError(m.adapterNotFoundEmpty(name), {
        hint: m.adapterNotFoundEmptyHint,
        action: "bb-browser site update",
      });
    }
    throw new CliCommandError(m.adapterNotFound(name), {
      hint: m.adapterNotFoundRunHint,
      action: "bb-browser site list",
    });
  }

  // --- Main path: parse CLI args locally and send site_run to daemon ---
  const argMap = parseSiteArgs(args, site.args || {}, name);

  const send = options.send ?? sendCommand;
  const resp: Response = await send({
    method: "site_run",
    siteName: name,
    siteArgs: argMap,
    ...(options.tabId !== undefined ? { tabId: options.tabId } : {}),
    ...(options.rawEnvelope ? { rawEnvelope: true } : {}),
  } as Request);

  if (resp.error) {
    const errMessage = resp.error.message || m.runFailedFallback(name);
    const domain = site.domain;
    const isMissingArg = /Missing required argument/i.test(errMessage);
    const isInvalidArg = /Invalid argument/i.test(errMessage);
    const isUserInputError = isMissingArg || isInvalidArg;

    let action: string | undefined = `bb-browser site info ${name}`;
    let hint: string | undefined;
    let reportable = false;
    if (isInvalidArg) {
      const argNameMatch = errMessage.match(/Invalid argument "([^"]+)"/i);
      const argDesc = argNameMatch?.[1] ? site.args?.[argNameMatch[1]]?.description : undefined;
      hint = argDesc ? m.invalidArgWithDescHint(argDesc, name) : m.invalidArgHint(name);
    } else if (isMissingArg) {
      hint = m.missingArgHint;
    } else {
      const browserMode = await resolveActiveBrowserMode(options);
      const resolved = resolveSiteErrorHint(
        { error: errMessage, hint: resp.error.hint, action: resp.error.action },
        domain,
        { browserMode, locale },
      );
      hint = resolved.hint;
      action = resolved.action;
      reportable = resolved.reportable;
    }

    throw cliErrorFromResponseError(resp.error, m.runFailedFallback(name), {
      hint: resp.error.hint ?? hint,
      action: resp.error.action ?? action,
      ...(!isUserInputError && reportable
        ? { reportHint: resp.error.reportHint ?? getAdapterReportHint(name, locale) }
        : {}),
    });
  }
  const runResult = unwrapCommandResponse(resp, "site_run failed", {
    json: options.json,
    locale,
  });

  const result = runResult.result;
  if (result === undefined || result === null) {
    emitSiteOutput(
      null,
      options,
      () => {
        console.log(m.noOutput);
      },
      { envelope: true },
    );
    return;
  }

  // Unwrap verified outer content boundary envelope before JSON.parse so
  // text mode, --json, --jq, and defense-in-depth error detection operate on
  // the structured payload without double-encoding or spoofed-marker escapes.
  const boundary = typeof result === "string" ? parseContentBoundary(result) : null;
  const rawPayload = boundary ? boundary.content : result;

  // Parse output
  let parsed: unknown;
  try {
    parsed = typeof rawPayload === "string" ? JSON.parse(rawPayload) : rawPayload;
  } catch {
    parsed = rawPayload;
  }
  parsed = unwrapPinixSiteResult(parsed, options.rawEnvelope === true);

  // Check for adapter-returned error
  if (
    typeof parsed === "object" &&
    parsed !== null &&
    "error" in parsed &&
    typeof (parsed as Record<string, unknown>).error === "string"
  ) {
    const errObj = parsed as { error: string; hint?: string; action?: string };
    const domain = site.domain;
    const browserMode = await resolveActiveBrowserMode(options);
    const { hint, action, reportable } = resolveSiteErrorHint(errObj, domain, {
      browserMode,
      locale,
    });
    throw new CliCommandError(errObj.error, {
      hint,
      action,
      ...(reportable ? { reportHint: getAdapterReportHint(name, locale) } : {}),
    });
  }

  emitSiteOutput(
    parsed,
    options,
    () => {
      if (boundary) {
        const formatted = typeof parsed === "string" ? parsed : JSON.stringify(parsed, null, 2);
        console.log(rewrapContentBoundary(formatted, boundary));
      } else {
        console.log(JSON.stringify(parsed, null, 2));
      }
    },
    { envelope: true, boundary },
  );
}

// ── 入口 ────────────────────────────────────────────────────────

function siteHelpText(locale: Locale): string {
  if (locale === "en") {
    return `bb-browser site - manage and run site adapters

Usage:
  bb-browser site list [platform]           List all available adapters (optionally by platform)
  bb-browser site info <name>               Show adapter metadata
  bb-browser site recommend                 Recommend adapters from history
  bb-browser site search <query...>         Search adapters (multi-word AND)
  bb-browser site <name> [args...]          Run an adapter (shorthand)
  bb-browser site run <name> [args...]      Run an adapter
  bb-browser site update                    Update the community adapter repo (git clone / fetch+merge)

Options:
  --jq <expr>                               Apply a jq filter to adapter JSON output
  --raw-envelope                            Keep the raw __pinix_site_result carrier metadata (data is unwrapped by default)

Directories:
  ${LOCAL_SITES_DIR}      Private adapters (preferred)
  ${COMMUNITY_SITES_DIR}   Community adapters

Examples:
  bb-browser site update
  bb-browser site list
  bb-browser site reddit/thread https://www.reddit.com/r/LocalLLaMA/comments/...
  bb-browser site twitter/user yan5xu
  bb-browser site search reddit user

Create a new adapter: bb-browser guide
Report an issue: gh issue create --repo ${ISSUE_REPO_SLUG} --title "[adapter-name] description"
         or: bb-browser site github/issue-create ${ISSUE_REPO_SLUG} --title "[adapter-name] description"
Community: https://github.com/${COMMUNITY_REPO_SLUG}`;
  }
  return `bb-browser site - 网站 CLI 化（管理和运行 site adapter）

用法:
  bb-browser site list [platform]           列出所有可用 adapter（可按平台过滤）
  bb-browser site info <name>               查看 adapter 元信息
  bb-browser site recommend                 基于历史记录推荐 adapter
  bb-browser site search <query>            搜索 adapter
  bb-browser site <name> [args...]          运行 adapter（简写）
  bb-browser site run <name> [args...]      运行 adapter
  bb-browser site update                    更新社区 adapter 库 (git clone / fetch+merge)

选项:
  --jq <expr>                               对 adapter JSON 结果应用 jq 过滤
  --raw-envelope                            保留原始 __pinix_site_result carrier 元数据（默认解包 data）

目录:
  ${LOCAL_SITES_DIR}      私有 adapter（优先）
  ${COMMUNITY_SITES_DIR}   社区 adapter

示例:
  bb-browser site update
  bb-browser site list
  bb-browser site reddit/thread https://www.reddit.com/r/LocalLLaMA/comments/...
  bb-browser site twitter/user yan5xu
  bb-browser site search reddit

创建新 adapter: bb-browser guide
报告问题: gh issue create --repo ${ISSUE_REPO_SLUG} --title "[adapter-name] 描述"
         或: bb-browser site github/issue-create ${ISSUE_REPO_SLUG} --title "[adapter-name] 描述"
贡献社区: https://github.com/${COMMUNITY_REPO_SLUG}`;
}

export async function siteCommand(
  args: string[],
  options: SiteOptions = {}
): Promise<void> {
  const locale = options.locale ?? getCliLocale();
  const m = pickLocale(SITE_MESSAGES, locale);
  const subCommand = args[0];

  if (!subCommand || subCommand === "--help" || subCommand === "-h") {
    console.log(siteHelpText(locale));
    return;
  }

  switch (subCommand) {
    case "list":   await siteList(options, args[1]); break;
    case "search": {
      // Join all positional words so a multi-word query ("reddit user") is
      // matched as a tokenized AND query (#299). A whitespace-only query is
      // treated as missing and rejected at the CLI boundary. Note this is an
      // intentional layering choice: matchSiteSearch() and the daemon
      // site_search handler treat an empty query as "list all", while the
      // interactive `site search` command requires at least one keyword.
      const query = args.slice(1).join(" ").trim();
      if (!query) {
        throw new CliUsageError(m.searchQueryRequired, m.searchQueryUsage);
      }
      await siteSearch(query, options);
      break;
    }
    case "info":
      if (!args[1]) {
        throw new CliUsageError(m.infoNameRequired, m.infoNameUsage);
      }
      await siteInfo(args[1], options);
      break;
    case "recommend":
      await siteRecommend(options);
      break;
    case "update":  await siteUpdate(options); break;
    case "run": {
      if (!args[1]) {
        throw new CliUsageError(m.runNameRequired, m.runNameUsage);
      }
      const runArgs = sliceAfter(options.rawArgs, args[1]) ?? args.slice(2);
      if (hasHelpFlag(runArgs)) {
        await siteInfo(args[1], options);
        return;
      }
      await siteRun(args[1], runArgs, options);
      break;
    }
    default:
      if (subCommand.includes("/")) {
        const runArgs = sliceAfter(options.rawArgs, subCommand) ?? args.slice(1);
        if (hasHelpFlag(runArgs)) {
          await siteInfo(subCommand, options);
          return;
        }
        await siteRun(subCommand, runArgs, options);
      } else {
        throw new CliUsageError(m.unknownSubcommand(subCommand), m.unknownSubcommandUsage);
      }
      break;
  }

  // 后台静默更新社区 adapter（`site update` 自己刚更新过，不再重复跑）
  startSilentUpdate(subCommand);
}
