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
  buildOpenClawAdapterFn,
  findSite,
  getAllSites,
  matchSiteSearch,
  scanSites,
  unwrapPinixSiteResult,
  validateSiteArgs,
  type Request,
  type Response,
  type SiteMeta,
} from "@bb-browser/shared";
import { getCliLocale, type Locale } from "../i18n.js";
import { sendCommand } from "../client.js";
import {
  CliCommandError,
  CliUsageError,
  cliErrorFromResponseError,
  unwrapCommandResponse,
} from "../cli-errors.js";
import { getDaemonStatus, tryDaemonCommand } from "../daemon-manager.js";
import { getHistoryDomains } from "../history-sqlite.js";
import { applyJq } from "../jq.js";
import type { OCTab, OcWaitForTabReadyOptions } from "../openclaw-bridge.js";
import { parseSiteArgs, sliceAfter } from "../site-args.js";
import {
  existsSync,
  mkdirSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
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

/**
 * 校验社区库地址（`BB_SITES_REPO` 或显式传入的 targetUrl）。
 *
 * 允许 HTTPS / SSH（`git@host:owner/repo.git`、`ssh://...`）/ 本地路径 / `file://`，
 * 拒绝控制字符与 NUL 字节、前导 `-`（git 选项注入）以及不安全的 git remote helper（`ext::`、`fd::`）。
 */
export function validateCommunityRepoUrl(rawUrl: string): string {
  if (hasControlCharacters(rawUrl)) {
    throw new Error("无效的社区库地址（BB_SITES_REPO）：不能包含控制字符或 NUL 字节");
  }
  const url = rawUrl.trim();
  if (!url) {
    throw new Error("无效的社区库地址（BB_SITES_REPO）：地址不能为空");
  }
  if (url.startsWith("-")) {
    throw new Error(`无效的社区库地址（BB_SITES_REPO）：不能以 "-" 开头（${url}）`);
  }
  if (UNSAFE_GIT_HELPER_PATTERN.test(url)) {
    throw new Error(`无效的社区库地址（BB_SITES_REPO）：禁止使用不安全的 git remote helper（${url}）`);
  }
  return url;
}

/** 社区库地址：默认维护 fork，`BB_SITES_REPO` 可覆盖到企业镜像 / 自建源 */
export function getCommunityRepo(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.BB_SITES_REPO;
  if (raw === undefined) return COMMUNITY_REPO;
  if (hasControlCharacters(raw)) {
    return validateCommunityRepoUrl(raw);
  }
  const trimmed = raw.trim();
  if (!trimmed) return COMMUNITY_REPO;
  return validateCommunityRepoUrl(trimmed);
}

/** adapter 报错时给出的 issue 提交方式（指向开启 Issues 的 bb-browser 仓库） */
export function getAdapterReportHint(name: string): string {
  return `If this is an adapter bug, report via: gh issue create --repo ${ISSUE_REPO_SLUG} --title "[${name}] <description>" OR: bb-browser site github/issue-create ${ISSUE_REPO_SLUG} --title "[${name}] <description>"`;
}

/** detached HEAD 时无法确定要更新的分支 */
const DETACHED_HEAD_ERROR = "Detached HEAD: 无法确定要更新的分支，请先 git checkout main";

export interface OpenClawBridgeOverrides {
  ocGetTabs?: () => OCTab[];
  ocFindTabByDomain?: (tabs: OCTab[], domain: string, strictDomain?: boolean) => OCTab | undefined;
  ocOpenTab?: (url: string) => string;
  ocEvaluate?: (targetId: string, fn: string) => unknown;
  ocWaitForTabReady?: (targetId: string, options?: OcWaitForTabReadyOptions) => Promise<void>;
}

export interface SiteOptions {
  json?: boolean;
  tabId?: string | number;
  days?: number;
  jq?: string;
  rawEnvelope?: boolean;
  openclaw?: boolean;
  /** 原始 argv（不含 node 与脚本路径）。全局 parseArgs 会丢弃未识别的 --flag，adapter 参数必须从这里取 */
  rawArgs?: string[];
  /** Test seams — production uses local catalog loaders, daemon client, and OpenClaw bridge. */
  loadSites?: () => Promise<SiteMeta[]>;
  lookupSite?: (name: string) => Promise<SiteMeta | null>;
  send?: (request: Request) => Promise<Response>;
  getStatus?: () => Promise<Record<string, unknown> | null>;
  openclawBridge?: OpenClawBridgeOverrides;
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
  { envelope = false }: { envelope?: boolean } = {},
): void {
  if (options.jq) {
    const expr = normalizeSiteJqExpr(data, options.jq);
    const results = applyJq(data, expr);
    for (const r of results) {
      console.log(typeof r === "string" ? r : JSON.stringify(r));
    }
    return;
  }

  if (options.json) {
    console.log(envelope ? JSON.stringify({ result: data }) : JSON.stringify(data, null, 2));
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

function resolveOpenClawTabById(tabs: OCTab[], requestedTabId: string | number): OCTab {
  const wanted = String(requestedTabId).trim();
  const exact = tabs.find((tab) => tab.targetId === wanted);
  if (exact) return exact;

  const prefixMatches = tabs.filter((tab) => tab.targetId.startsWith(wanted));
  if (prefixMatches.length === 1) return prefixMatches[0];
  if (prefixMatches.length > 1) {
    throw new CliCommandError(
      `OpenClaw tab "${wanted}" is ambiguous (${prefixMatches.length} matching tabs).`,
      {
        hint: "Pass a longer or full targetId to --tab.",
        action: "npx openclaw browser tabs --json",
      },
    );
  }

  throw new CliCommandError(
    `OpenClaw tab "${wanted}" not found.`,
    {
      hint: "Run OpenClaw browser tabs to list available tab IDs, or omit --tab to match by domain.",
      action: "npx openclaw browser tabs --json",
    },
  );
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
}

/**
 * 根据 URL 检查是否有对应的 site adapter，返回提示文本
 * 优先查询运行中的 daemon 内存缓存，daemon 不可用时回退到共享异步加载器。
 */
export async function getSiteHintForDomain(
  url: string,
  options: SiteHintOptions = {},
): Promise<string | null> {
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
      return `该网站有 ${matched.length} 个 site adapter 可直接获取数据，无需手动操作浏览器。试试: ${example}`;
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
    return `该网站有 ${names.length} 个 site adapter 可直接获取数据，无需手动操作浏览器。试试: ${example}`;
  } catch {
    return null;
  }
}

/**
 * Find a site adapter JS file locally by name (for openclaw fallback).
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
      console.log("未找到任何 site adapter。");
      console.log("  安装社区 adapter: bb-browser site update");
      console.log(`  私有 adapter 目录: ${LOCAL_SITES_DIR}`);
      return;
    }

    if (sites.length === 0) {
      console.log(`未找到平台 "${platformFilter}" 的 adapter。`);
      console.log("  查看所有: bb-browser site list");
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
  const locale = getCliLocale();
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
export function parseSiteUpdateBranch(stdout: string): string {
  const branch = stdout.trim();
  if (!branch || branch === "HEAD") {
    throw new Error(DETACHED_HEAD_ERROR);
  }
  return branch;
}

/** 同步跑一条 git 命令；失败时抛出带真实 argv 的错误 */
function runGitSync(args: string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf-8", stdio: "pipe" });
  const command = formatGitCommand(args);
  if (result.error) {
    throw new Error(`${command}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim();
    const code = result.status ?? result.signal ?? "unknown";
    throw new Error(detail ? `${command} 失败 (${code}): ${detail}` : `${command} 失败 (${code})`);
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
): RemoteMigrationDecision {
  const target = normalizeGitRemoteUrl(targetUrl);
  const current = normalizeGitRemoteUrl(currentRemoteUrl);

  if (!target) {
    return {
      status: "other",
      args: null,
      hint: `社区库地址无法识别（${targetUrl}），保持不动`,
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
      hint: `origin 不是旧上游 ${LEGACY_COMMUNITY_REPO_SLUG}（当前 ${currentRemoteUrl.trim()}），保持不动`,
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
  const run = options.run ?? runGitSync;

  let previous: string | null = null;
  try {
    previous = run(["remote", "get-url", "origin"], dir).trim();
  } catch {
    // 读不到 origin（目录损坏 / 不是 clone）：按「没有 origin」处理，走 add 并让错误带 argv
    previous = null;
  }

  const targetUrl = options.targetUrl !== undefined
    ? validateCommunityRepoUrl(options.targetUrl)
    : getCommunityRepo();

  const decision = planRemoteMigration(
    previous ?? "",
    targetUrl,
    options.legacyUrl ?? LEGACY_COMMUNITY_REPO,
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
): CommunitySitesUpdateResult {
  const branch = parseSiteUpdateBranch(
    runGitSync(["rev-parse", "--abbrev-ref", "HEAD"], dir)
  );
  const commands = getSiteUpdatePullCommands(branch);
  runGitWithLockRetry(commands.fetch, dir);
  runGitWithLockRetry(commands.merge, dir);
  return { branch, commands };
}

// ── 社区库更新（后台静默）────────────────────────────────────────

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
  /** 解析当前分支（本地 rev-parse，不联网）；返回 null 表示跳过 */
  resolveBranch?: (dir: string) => string | null;
  spawn?: SpawnFn;
}

/** 本地 rev-parse 取分支；detached HEAD 或失败返回 null */
function resolveCommunitySitesBranch(dir: string): string | null {
  try {
    return parseSiteUpdateBranch(runGitSync(["rev-parse", "--abbrev-ref", "HEAD"], dir));
  } catch {
    return null;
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

  const branch = (deps.resolveBranch ?? resolveCommunitySitesBranch)(dir);
  if (!branch) return false;

  const child = (deps.spawn ?? defaultSpawn)("git", getSilentUpdatePullArgs(branch), {
    cwd: dir,
    stdio: "ignore",
    detached: true,
  });
  child.unref();
  return true;
}

async function siteUpdate(options: SiteOptions = {}): Promise<void> {
  const updateMode = existsSync(join(COMMUNITY_SITES_DIR, ".git")) ? "pull" : "clone";
  let communityRepo: string;
  try {
    communityRepo = getCommunityRepo();
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    throw new CliCommandError(message, { updateMode }, { cause: e });
  }
  mkdirSync(BB_DIR, { recursive: true });
  let sourceMigration: RemoteMigrationResult | null = null;

  if (updateMode === "pull") {
    if (!options.json) {
      console.log("更新社区 site adapter 库...");
    }
    // 只有 origin 还是旧上游 epiral/bb-sites 时才迁移；用户自有 fork / 镜像保持不动（#136）
    try {
      sourceMigration = migrateCommunitySitesRemote(COMMUNITY_SITES_DIR, { targetUrl: communityRepo });
      if (!options.json) {
        if (sourceMigration.migrated) {
          console.log(`  源已切换: ${sourceMigration.previous || "(无 origin)"} → ${communityRepo}`);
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
      throw new CliCommandError(`切换社区库源失败: ${message}`, { action, updateMode }, { cause: e });
    }
    // 默认给 main 的两条命令：detached HEAD 时 action 仍是可执行的修复步骤
    let commands = getSiteUpdatePullCommands("main");
    try {
      commands = runCommunitySitesUpdate().commands;
      if (!options.json) {
        console.log("更新完成。");
        console.log("");
        console.log("💡 运行 bb-browser site recommend 看看哪些和你的浏览习惯匹配");
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const steps = `${formatGitCommand(commands.fetch)} && ${formatGitCommand(commands.merge)}`;
      // detached HEAD 时先切回分支，否则 ff 只会推进游离头
      const action = message.includes(DETACHED_HEAD_ERROR)
        ? `cd ${COMMUNITY_SITES_DISPLAY} && git checkout main && ${steps}`
        : `cd ${COMMUNITY_SITES_DISPLAY} && ${steps}`;
      throw new CliCommandError(`更新失败: ${message}`, { action, updateMode }, { cause: e });
    }
  } else {
    if (!options.json) {
      console.log(`克隆社区 adapter 库: ${communityRepo}`);
    }
    const cloneArgs = getSiteUpdateCloneArgs(communityRepo, COMMUNITY_SITES_DIR);
    try {
      runGitSync(cloneArgs, BB_DIR);
      if (!options.json) {
        console.log("克隆完成。");
        console.log("");
        console.log("💡 运行 bb-browser site recommend 看看哪些和你的浏览习惯匹配");
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
const manualAction = formatGitCommand(["clone", "--", communityRepo, COMMUNITY_SITES_DISPLAY]);
      throw new CliCommandError(`克隆失败: ${message}`, { action: manualAction, updateMode }, { cause: e });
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
    console.log(`已安装 ${sites.length} 个社区 adapter。`);
    console.log(`⭐ Like bb-browser? → bb-browser star`);
  });
}

async function siteInfo(name: string, options: SiteOptions): Promise<void> {
  const site = await (options.lookupSite ?? findSite)(name);

  if (!site) {
    if (await isCatalogEmpty(options)) {
      throw new CliCommandError(`Site adapter "${name}" not found (no site adapters installed)`, {
        hint: "No site adapters are installed yet. Run 'bb-browser site update' to download the community adapter library.",
        action: "bb-browser site update",
      });
    }
    throw new CliCommandError(`Site adapter "${name}" not found`, {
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
    console.log("参数：");

    const argEntries = Object.entries(site.args || {});
    if (argEntries.length === 0) {
      console.log("  （无）");
    } else {
      for (const [argName, argDef] of argEntries) {
        const requiredText = argDef.required ? "必填" : "可选";
        const description = argDef.description || "";
        const patternText = argDef.pattern ? ` [pattern: ${argDef.pattern}]` : "";
        console.log(`  ${argName} (${requiredText})    ${description}${patternText}`.trimEnd());
      }
    }

    console.log();
    console.log("示例：");
    console.log(`  ${site.example || `bb-browser site ${name}`}`);
    console.log();
    console.log(`域名：${site.domain || "（未声明）"}`);
    if (site.startPath) {
      console.log(`起始路径：${site.startPath}`);
    }
    console.log(`只读：${site.readOnly ? "是" : "否"}`);
    console.log(`来源：${site.source}`);
    console.log(`文件：${site.filePath}`);
  });
}

async function siteRecommend(options: SiteOptions): Promise<void> {
  const days = options.days ?? 30;
  const sites = await (options.loadSites ?? getAllSites)();
  if (sites.length === 0 && !options.json && !options.jq) {
    console.log("未找到任何 site adapter。");
    console.log("  安装社区 adapter: bb-browser site update");
    console.log(`  私有 adapter 目录: ${LOCAL_SITES_DIR}`);
    return;
  }

  const historyDomains: HistoryDomain[] = getHistoryDomains(days, {
    onError: (info) => {
      // 未找到 History 文件时 runHistoryQuery 静默返回空数组，不会进入这里。
      console.warn(`提示：${info.message}`);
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
    console.log(`基于你个人浏览器最近 ${days} 天的浏览记录：`);
    console.log();

    console.log("🎯 你常访问这些网站，已有对应 adapter：");
    console.log("   （注：推荐来自个人浏览器历史；若当前使用独立托管窗口而非附加个人 Chrome，需要登录的网站需先在托管窗口登录一次，或开启 Chrome 远程调试以复用个人登录态）");
    console.log();
    if (available.length === 0) {
      console.log("  （暂无匹配的 adapter）");
    } else {
      for (const item of available) {
        console.log(`  ${item.domain.padEnd(20)} ${item.visits} 次访问    ${item.adapterCount} 个命令`);
        console.log(`    试试: ${item.adapters[0]?.example || `bb-browser site ${item.adapters[0]?.name || ""}`}`);
        console.log();
      }
    }

    console.log("📋 你常用但还没有 adapter：");
    console.log();
    if (notAvailable.length === 0) {
      console.log("  （暂无）");
    } else {
      for (const item of notAvailable) {
        console.log(`  ${item.domain.padEnd(20)} ${item.visits} 次访问`);
      }
    }

    console.log();
    console.log('💡 跟你的 AI Agent 说 "把 notion.so CLI 化"，它就能自动完成。');
    console.log();
    console.log(`所有分析纯本地完成。用 --days 7 只看最近一周。`);
  });
}

async function siteRun(
  name: string,
  args: string[],
  options: SiteOptions
): Promise<void> {
  const lookup = options.lookupSite ?? findSite;
  const site = await lookup(name);

  if (!site) {
    if (await isCatalogEmpty(options)) {
      throw new CliCommandError(`Site adapter "${name}" not found (no site adapters installed)`, {
        hint: "No site adapters are installed yet. Run 'bb-browser site update' to download the community adapter library.",
        action: "bb-browser site update",
      });
    }
    throw new CliCommandError(`Site adapter "${name}" not found`, {
      hint: "Run 'bb-browser site list' to see installed adapters or 'bb-browser site update' to fetch community adapters.",
      action: "bb-browser site list",
    });
  }

  // OpenClaw path — runs directly from local adapter files without starting the daemon
  if (options.openclaw) {
    const argMap = parseSiteArgs(args, site.args || {}, name);
    try {
      validateSiteArgs(site, argMap);
    } catch (err) {
      throw new CliUsageError(
        err instanceof Error ? err.message : String(err),
        `Run 'bb-browser site info ${name}' to see adapter usage.`,
      );
    }

    const jsContent = await readFile(site.filePath, "utf-8");
    const jsBody = jsContent.replace(/\/\*\s*@meta[\s\S]*?\*\//, "").trim();
    const argsJson = JSON.stringify(argMap);

    const bridgeModule = options.openclawBridge ? null : await import("../openclaw-bridge.js");
    const ocGetTabs = options.openclawBridge?.ocGetTabs ?? bridgeModule!.ocGetTabs;
    const ocFindTabByDomain = options.openclawBridge?.ocFindTabByDomain ?? bridgeModule!.ocFindTabByDomain;
    const ocOpenTab = options.openclawBridge?.ocOpenTab ?? bridgeModule!.ocOpenTab;
    const ocEvaluate = options.openclawBridge?.ocEvaluate ?? bridgeModule!.ocEvaluate;
    const ocWaitForTabReady = options.openclawBridge?.ocWaitForTabReady ?? bridgeModule!.ocWaitForTabReady;

    let targetId: string;

    if (options.tabId !== undefined) {
      const tabs = ocGetTabs();
      const matchedTab = resolveOpenClawTabById(tabs, options.tabId);
      targetId = matchedTab.targetId;
    } else if (site.domain) {
      const tabs = ocGetTabs();
      const existing = ocFindTabByDomain(tabs, site.domain, site.strictDomain);
      if (existing) {
        targetId = existing.targetId;
      } else {
        const startPath =
          typeof site.startPath === "string" && site.startPath.startsWith("/") && !site.startPath.startsWith("//")
            ? site.startPath
            : "";
        targetId = ocOpenTab(`https://${site.domain}${startPath}`);
        await ocWaitForTabReady(targetId, {
          expectedDomain: site.domain,
          strictDomain: site.strictDomain,
        });
      }
    } else {
      const tabs = ocGetTabs();
      if (tabs.length === 0) {
        throw new Error("No tabs open in OpenClaw browser");
      }
      targetId = tabs[0].targetId;
    }

    const wrappedFn = buildOpenClawAdapterFn(jsBody, argsJson, {
      domain: site.domain,
      browserLabel: "your OpenClaw browser",
    });
    const rawParsed = ocEvaluate(targetId, wrappedFn);
    const parsed = unwrapPinixSiteResult(rawParsed, options.rawEnvelope === true);

    if (typeof parsed === "object" && parsed !== null && "error" in parsed) {
      const errObj = parsed as { error: string; hint?: string; action?: string };
      const { hint, action, reportable } = resolveSiteErrorHint(errObj, site.domain, {
        browserMode: "openclaw",
        browserLabel: "your OpenClaw browser",
      });
      throw new CliCommandError(errObj.error, {
        hint,
        action,
        ...(reportable ? { reportHint: getAdapterReportHint(name) } : {}),
      });
    }

    emitSiteOutput(
      parsed,
      options,
      () => {
        console.log(JSON.stringify(parsed, null, 2));
      },
      { envelope: true },
    );
    return;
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
    const errMessage = resp.error.message || `Failed to run site "${name}"`;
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
      hint = argDesc
        ? `Expected ${argDesc}. Check the argument format with 'bb-browser site info ${name}' and retry.`
        : `Check the argument format with 'bb-browser site info ${name}' and retry.`;
    } else if (isMissingArg) {
      hint = "Check the adapter usage and provide all required arguments, then retry.";
    } else {
      const browserMode = await resolveActiveBrowserMode(options);
      const resolved = resolveSiteErrorHint({ error: errMessage }, domain, { browserMode });
      hint = resolved.hint;
      action = resolved.action;
      reportable = resolved.reportable;
    }

    throw cliErrorFromResponseError(resp.error, `Failed to run site "${name}"`, {
      hint: resp.error.hint ?? hint,
      action: resp.error.action ?? action,
      ...(!isUserInputError && reportable
        ? { reportHint: resp.error.reportHint ?? getAdapterReportHint(name) }
        : {}),
    });
  }
  const runResult = unwrapCommandResponse(resp, "site_run failed", { json: options.json });

  const result = runResult.result;
  if (result === undefined || result === null) {
    emitSiteOutput(
      null,
      options,
      () => {
        console.log("(no output)");
      },
      { envelope: true },
    );
    return;
  }

  // Parse output
  let parsed: unknown;
  try {
    parsed = typeof result === "string" ? JSON.parse(result) : result;
  } catch {
    parsed = result;
  }
  parsed = unwrapPinixSiteResult(parsed, options.rawEnvelope === true);

  // Check for adapter-returned error
  if (typeof parsed === "object" && parsed !== null && "error" in parsed) {
    const errObj = parsed as { error: string; hint?: string; action?: string };
    const domain = site.domain;
    const browserMode = await resolveActiveBrowserMode(options);
    const { hint, action, reportable } = resolveSiteErrorHint(errObj, domain, { browserMode });
    throw new CliCommandError(errObj.error, {
      hint,
      action,
      ...(reportable ? { reportHint: getAdapterReportHint(name) } : {}),
    });
  }

  emitSiteOutput(
    parsed,
    options,
    () => {
      console.log(JSON.stringify(parsed, null, 2));
    },
    { envelope: true },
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
  const subCommand = args[0];

  if (!subCommand || subCommand === "--help" || subCommand === "-h") {
    console.log(siteHelpText(getCliLocale()));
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
        throw new CliUsageError(
          "site search: <query> is required (a blank/whitespace-only query is treated as missing).",
          "  Usage: bb-browser site search <query> [more words...]",
        );
      }
      await siteSearch(query, options);
      break;
    }
    case "info":
      if (!args[1]) {
        throw new CliUsageError(
          "site info: <name> is required.",
          "  Usage: bb-browser site info <name>",
        );
      }
      await siteInfo(args[1], options);
      break;
    case "recommend":
      await siteRecommend(options);
      break;
    case "update":  await siteUpdate(options); break;
    case "run": {
      if (!args[1]) {
        throw new CliUsageError(
          "site run: <name> is required.",
          "  Usage: bb-browser site run <name> [args...]\n  Try: bb-browser site list",
        );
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
        throw new CliUsageError(
          `site: unknown subcommand "${subCommand}".`,
          "  Available: list, info, recommend, search, run, update\n  Try: bb-browser site --help",
        );
      }
      break;
  }

  // 后台静默更新社区 adapter（`site update` 自己刚更新过，不再重复跑）
  startSilentUpdate(subCommand);
}
