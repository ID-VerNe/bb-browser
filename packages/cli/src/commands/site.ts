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

import type { Request, Response } from "@bb-browser/shared";
import { handleJqResponse, sendCommand } from "../client.js";
import { getHistoryDomains } from "../history-sqlite.js";
import { parseFlagPairs, parseSiteArgs, sliceAfter } from "../site-args.js";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import { resolveSiteErrorHint } from "../site-errors.js";
import { join, relative } from "node:path";
import { homedir } from "node:os";
import { spawn, spawnSync } from "node:child_process";

const BB_DIR = process.env.BB_BROWSER_HOME || join(homedir(), ".bb-browser");
const LOCAL_SITES_DIR = join(BB_DIR, "sites");
const COMMUNITY_SITES_DIR = join(BB_DIR, "bb-sites");
/** 维护中的社区 adapter 库；上游 `epiral/bb-sites` 已停更（#136） */
const COMMUNITY_REPO = "https://github.com/ID-VerNe/bb-sites.git";
/** 提示 / issue 命令里用的 owner/repo 短路径 */
const COMMUNITY_REPO_SLUG = "ID-VerNe/bb-sites";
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

/** adapter 报错时给出的 issue 提交方式（指向维护 fork，#136） */
export function getAdapterReportHint(name: string): string {
  return `If this is an adapter bug, report via: gh issue create --repo ${COMMUNITY_REPO_SLUG} --title "[${name}] <description>" OR: bb-browser site github/issue-create ${COMMUNITY_REPO_SLUG} --title "[${name}] <description>"`;
}

/** detached HEAD 时无法确定要更新的分支 */
const DETACHED_HEAD_ERROR = "Detached HEAD: 无法确定要更新的分支，请先 git checkout main";

export interface SiteOptions {
  json?: boolean;
  tabId?: string | number;
  days?: number;
  jq?: string;
  openclaw?: boolean;
  /** 原始 argv（不含 node 与脚本路径）。全局 parseArgs 会丢弃未识别的 --flag，adapter 参数必须从这里取 */
  rawArgs?: string[];
}

/** Adapter 参数定义 */
interface ArgDef {
  required?: boolean;
  description?: string;
}

/** Adapter 元数据 */
interface SiteMeta {
  name: string;
  description: string;
  domain: string;
  startPath?: string;
  args: Record<string, ArgDef>;
  capabilities?: string[];
  readOnly?: boolean;
  example?: string;
  filePath: string;
  source: "local" | "community";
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

function exitJsonError(error: string, extra: Record<string, unknown> = {}): never {
  console.log(JSON.stringify({ success: false, error, ...extra }, null, 2));
  process.exit(1);
}

/**
 * 从 JS 文件的 /* @meta JSON * / 块解析元数据
 */
function parseSiteMeta(filePath: string, source: "local" | "community"): SiteMeta | null {
  let content: string;
  try {
    content = readFileSync(filePath, "utf-8");
  } catch {
    return null;
  }

  // 从文件路径推断默认 name
  const sitesDir = source === "local" ? LOCAL_SITES_DIR : COMMUNITY_SITES_DIR;
  const relPath = relative(sitesDir, filePath);
  const defaultName = relPath.replace(/\.js$/, "").replace(/\\/g, "/");

  // 解析 /* @meta { ... } */ 块
  const metaMatch = content.match(/\/\*\s*@meta\s*\n([\s\S]*?)\*\//);
  if (metaMatch) {
    try {
      const metaJson = JSON.parse(metaMatch[1]);
      return {
        name: metaJson.name || defaultName,
        description: metaJson.description || "",
        domain: metaJson.domain || "",
        startPath: typeof metaJson.startPath === "string" ? metaJson.startPath : undefined,
        args: metaJson.args || {},
        capabilities: metaJson.capabilities,
        readOnly: metaJson.readOnly,
        example: metaJson.example,
        filePath,
        source,
      };
    } catch {
      // JSON 解析失败，回退到 @tag 模式
    }
  }

  // 回退：解析 // @tag 格式（兼容旧格式）
  const meta: SiteMeta = {
    name: defaultName,
    description: "",
    domain: "",
    args: {},
    filePath,
    source,
  };

  const tagPattern = /\/\/\s*@(\w+)[ \t]+(.*)/g;
  let match;
  while ((match = tagPattern.exec(content)) !== null) {
    const [, key, value] = match;
    switch (key) {
      case "name": meta.name = value.trim(); break;
      case "description": meta.description = value.trim(); break;
      case "domain": meta.domain = value.trim(); break;
      case "args":
        for (const arg of value.trim().split(/[,\s]+/).filter(Boolean)) {
          meta.args[arg] = { required: true };
        }
        break;
      case "example": meta.example = value.trim(); break;
    }
  }

  return meta;
}

/**
 * 扫描目录下所有 .js 文件
 */
export function scanSites(dir: string, source: "local" | "community"): SiteMeta[] {
  if (!existsSync(dir)) return [];
  const sites: SiteMeta[] = [];

  function walk(currentDir: string): void {
    let entries;
    try { entries = readdirSync(currentDir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name);
      if (entry.isDirectory() && !entry.name.startsWith(".")) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".js") && entry.name !== "_helper.js") {
        const meta = parseSiteMeta(fullPath, source);
        if (meta) sites.push(meta);
      }
    }
  }

  walk(dir);
  return sites;
}

/**
 * 根据 URL 检查是否有对应的 site adapter，返回提示文本
 */
export function getSiteHintForDomain(url: string): string | null {
  try {
    const hostname = new URL(url).hostname;
    const sites = getAllSites();
    const matched = sites.filter(s => s.domain && (hostname === s.domain || hostname.endsWith("." + s.domain)));
    if (matched.length === 0) return null;
    const names = matched.map(s => s.name);
    const example = matched[0].example || `bb-browser site ${names[0]}`;
    return `该网站有 ${names.length} 个 site adapter 可直接获取数据，无需手动操作浏览器。试试: ${example}`;
  } catch {
    return null;
  }
}

/**
 * 获取所有 adapter（私有优先）
 */
function getAllSites(): SiteMeta[] {
  const community = scanSites(COMMUNITY_SITES_DIR, "community");
  const local = scanSites(LOCAL_SITES_DIR, "local");

  const byName = new Map<string, SiteMeta>();
  for (const s of community) byName.set(s.name, s);
  for (const s of local) byName.set(s.name, s);

  return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Find a site adapter JS file locally by name (for openclaw fallback).
 */
function findLocalSiteFile(name: string): string | null {
  const sites = getAllSites();
  const site = sites.find(s => s.name === name);
  return site?.filePath ?? null;
}

// ── 子命令 ──────────────────────────────────────────────────────

async function siteList(options: SiteOptions): Promise<void> {
  const resp: Response = await sendCommand({
    method: "site_list",
  } as Request);

  if (resp.error) {
    if (options.json) {
      exitJsonError(resp.error.message || "site_list failed");
    }
    console.error(`[error] site list: ${resp.error.message || "failed"}`);
    process.exit(1);
  }

  const sites: Array<{ name: string; description: string; domain: string; source: string }> =
    (resp.result as any)?.sites || [];

  if (sites.length === 0) {
    if (options.json) {
      console.log("[]");
      return;
    }
    console.log("未找到任何 site adapter。");
    console.log("  安装社区 adapter: bb-browser site update");
    console.log(`  私有 adapter 目录: ${LOCAL_SITES_DIR}`);
    return;
  }

  if (options.json) {
    console.log(JSON.stringify(sites, null, 2));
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
}

async function siteSearch(query: string, options: SiteOptions): Promise<void> {
  const resp: Response = await sendCommand({
    method: "site_search",
    query,
  } as Request);

  if (resp.error) {
    if (options.json) {
      exitJsonError(resp.error.message || "site_search failed");
    }
    console.error(`[error] site search: ${resp.error.message || "failed"}`);
    process.exit(1);
  }

  const matches: Array<{ name: string; description: string; domain: string; source: string }> =
    (resp.result as any)?.sites || [];

  if (matches.length === 0) {
    if (options.json) {
      console.log("[]");
      return;
    }
    console.log(`未找到匹配 "${query}" 的 adapter。`);
    console.log("  查看所有: bb-browser site list");
    return;
  }

  if (options.json) {
    console.log(JSON.stringify(matches, null, 2));
    return;
  }

  for (const s of matches) {
    const src = s.source === "local" ? " (local)" : "";
    console.log(`${s.name.padEnd(24)} ${s.description}${src}`);
  }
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

function siteUpdate(options: SiteOptions = {}): void {
  const updateMode = existsSync(join(COMMUNITY_SITES_DIR, ".git")) ? "pull" : "clone";
  let communityRepo: string;
  try {
    communityRepo = getCommunityRepo();
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (options.json) {
      exitJsonError(message, { updateMode });
    }
    console.error(`[error] ${message}`);
    process.exit(1);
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
      if (options.json) {
        exitJsonError(`切换社区库源失败: ${message}`, { action, updateMode });
      }
      console.error(`切换社区库源失败: ${message}`);
      console.error(`  手动修复: ${action}`);
      process.exit(1);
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
      if (options.json) {
        exitJsonError(`更新失败: ${message}`, { action, updateMode });
      }
      console.error(`更新失败: ${message}`);
      console.error(`  手动修复: ${action}`);
      process.exit(1);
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
      if (options.json) {
        exitJsonError(`克隆失败: ${message}`, { action: manualAction, updateMode });
      }
      console.error(`克隆失败: ${message}`);
      console.error(`  手动修复: ${manualAction}`);
      process.exit(1);
    }
  }

  const sites = scanSites(COMMUNITY_SITES_DIR, "community");
  if (options.json) {
    console.log(JSON.stringify({
      success: true,
      updateMode,
      communityRepo,
      communityDir: COMMUNITY_SITES_DIR,
      siteCount: sites.length,
      ...(sourceMigration ? { sourceMigration: formatSourceMigration(sourceMigration) } : {}),
    }, null, 2));
    return;
  }

  console.log(`已安装 ${sites.length} 个社区 adapter。`);
  console.log(`⭐ Like bb-browser? → bb-browser star`);
}

async function siteInfo(name: string, options: SiteOptions): Promise<void> {
  const resp: Response = await sendCommand({
    method: "site_info",
    siteName: name,
  } as Request);

  if (resp.error) {
    if (options.json) {
      exitJsonError(resp.error.message || `adapter "${name}" not found`, { action: "bb-browser site list" });
    }
    console.error(`[error] site info: ${resp.error.message || `adapter "${name}" not found`}.`);
    console.error("  Try: bb-browser site list");
    process.exit(1);
  }

  const site = resp.result as any;

  if (options.json) {
    console.log(JSON.stringify({
      name: site.name, description: site.description, domain: site.domain,
      args: site.args, example: site.example, readOnly: site.readOnly,
    }, null, 2));
    return;
  }

  console.log(`${site.name} — ${site.description}`);
  console.log();
  console.log("参数：");

  const argEntries = Object.entries(site.args || {});
  if (argEntries.length === 0) {
    console.log("  （无）");
  } else {
    for (const [argName, argDef] of argEntries) {
      const ad = argDef as { required?: boolean; description?: string };
      const requiredText = ad.required ? "必填" : "可选";
      const description = ad.description || "";
      console.log(`  ${argName} (${requiredText})    ${description}`.trimEnd());
    }
  }

  console.log();
  console.log("示例：");
  console.log(`  ${site.example || `bb-browser site ${name}`}`);
  console.log();
  console.log(`域名：${site.domain || "（未声明）"}`);
  console.log(`只读：${site.readOnly ? "是" : "否"}`);
}

async function siteRecommend(options: SiteOptions): Promise<void> {
  const days = options.days ?? 30;
  const historyDomains: HistoryDomain[] = getHistoryDomains(days);
  const sites = getAllSites();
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

  if (options.jq) {
    handleJqResponse({ result: jsonData as any });
  }

  if (options.json) {
    console.log(JSON.stringify(jsonData, null, 2));
    return;
  }

  console.log(`基于你最近 ${days} 天的浏览记录：`);
  console.log();

  console.log("🎯 你常用这些网站，可以直接用：");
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
}

async function siteRun(
  name: string,
  args: string[],
  options: SiteOptions
): Promise<void> {
  // OpenClaw path — alternative execution, kept in CLI
  if (options.openclaw) {
    // Need site meta for openclaw path — fetch from daemon
    const infoResp: Response = await sendCommand({
      method: "site_info",
      siteName: name,
    } as Request);
    const site = infoResp.result ? (infoResp.result as any) : null;
    if (!site) {
      if (options.json) {
        exitJsonError(`site "${name}" not found`, { action: "bb-browser site list" });
      }
      console.error(`[error] site: "${name}" not found.`);
      console.error("  Try: bb-browser site list");
      process.exit(1);
    }

    // Parse args for openclaw (need arg names from site meta)
    const argMap = parseSiteArgs(args, site.args || {});

    // Fetch JS content from daemon is not feasible, so read locally for openclaw
    // This is a CLI-only fallback path
    const siteJsPath = findLocalSiteFile(name);
    if (!siteJsPath) {
      exitJsonError(`Cannot find JS file for "${name}" locally (openclaw requires local files)`);
    }

    const jsContent = readFileSync(siteJsPath, "utf-8");
    const jsBody = jsContent.replace(/\/\*\s*@meta[\s\S]*?\*\//, "").trim();
    const argsJson = JSON.stringify(argMap);

    const { ocGetTabs, ocFindTabByDomain, ocOpenTab, ocEvaluate } = await import("../openclaw-bridge.js");

    let targetId: string;

    if (site.domain) {
      const tabs = ocGetTabs();
      const existing = ocFindTabByDomain(tabs, site.domain);
      if (existing) {
        targetId = existing.targetId;
      } else {
        const startPath =
          typeof site.startPath === "string" && site.startPath.startsWith("/") && !site.startPath.startsWith("//")
            ? site.startPath
            : "";
        targetId = ocOpenTab(`https://${site.domain}${startPath}`);
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }
    } else {
      const tabs = ocGetTabs();
      if (tabs.length === 0) {
        throw new Error("No tabs open in OpenClaw browser");
      }
      targetId = tabs[0].targetId;
    }

    const wrappedFn = `async () => { const __fn = ${jsBody}; return await __fn(${argsJson}); }`;
    const parsed = ocEvaluate(targetId, wrappedFn);

    if (typeof parsed === "object" && parsed !== null && "error" in parsed) {
      const errObj = parsed as { error: string; hint?: string; action?: string };
      const { hint, action } = resolveSiteErrorHint(errObj, site.domain, "your OpenClaw browser");
      const reportHint = getAdapterReportHint(name);

      if (options.json) {
        console.log(JSON.stringify({ error: { message: errObj.error }, hint, ...(action ? { action } : {}), reportHint }));
      } else {
        console.error(`[error] site ${name}: ${errObj.error}`);
        if (hint) console.error(`  Hint: ${hint}`);
        if (action) console.error(`  Action: ${action}`);
        console.error(`  Report: gh issue create --repo ${COMMUNITY_REPO_SLUG} --title "[${name}] ..."`);
        console.error(`     or: bb-browser site github/issue-create ${COMMUNITY_REPO_SLUG} --title "[${name}] ..."`);
      }
      process.exit(1);
    }

    if (options.jq) {
      const { applyJq } = await import("../jq.js");
      const expr = options.jq.replace(/^\.data\./, '.');
      const results = applyJq(parsed, expr);
      for (const r of results) {
        console.log(typeof r === "string" ? r : JSON.stringify(r));
      }
    } else if (options.json) {
      console.log(JSON.stringify({ result: parsed }));
    } else {
      console.log(JSON.stringify(parsed, null, 2));
    }
    return;
  }

  // --- Main path: parse CLI args and send site_run to daemon ---

  // We need arg names to map positional args → named args.
  // Fetch site meta from daemon first.
  const infoResp: Response = await sendCommand({
    method: "site_info",
    siteName: name,
  } as Request);

  // Build argMap from CLI args
  const argMap: Record<string, string> = {};

  if (infoResp.result) {
    const site = infoResp.result as any;
    Object.assign(argMap, parseSiteArgs(args, site.args || {}));
  } else {
    // Site not found — still try sending to daemon (it will produce a proper error)
    Object.assign(argMap, parseFlagPairs(args));
  }

  // Send site_run to daemon
  const resp: Response = await sendCommand({
    method: "site_run",
    siteName: name,
    siteArgs: argMap,
    ...(options.tabId !== undefined ? { tabId: options.tabId } : {}),
  } as Request);

  if (resp.error) {
    if (options.json) {
      console.log(JSON.stringify({ error: { message: resp.error.message || "site_run failed" } }));
    } else {
      console.error(`[error] site ${name}: ${resp.error.message || "site_run failed"}`);
    }
    process.exit(1);
  }

  const result = resp.result?.result;
  if (result === undefined || result === null) {
    if (options.json) {
      console.log(JSON.stringify({ result: null }));
    } else {
      console.log("(no output)");
    }
    return;
  }

  // Parse output
  let parsed: unknown;
  try {
    parsed = typeof result === "string" ? JSON.parse(result) : result;
  } catch {
    parsed = result;
  }

  // Check for adapter-returned error
  if (typeof parsed === "object" && parsed !== null && "error" in parsed) {
    const errObj = parsed as { error: string; hint?: string; action?: string };
    // Try to get domain from info resp
    const domain = infoResp.result ? (infoResp.result as any)?.domain : undefined;
    const { hint, action } = resolveSiteErrorHint(errObj, domain);
    const reportHint = getAdapterReportHint(name);

    if (options.json) {
      console.log(JSON.stringify({ error: { message: errObj.error }, hint, ...(action ? { action } : {}), reportHint }));
    } else {
      console.error(`[error] site ${name}: ${errObj.error}`);
      if (hint) console.error(`  Hint: ${hint}`);
      if (action) console.error(`  Action: ${action}`);
      console.error(`  Report: gh issue create --repo ${COMMUNITY_REPO_SLUG} --title "[${name}] ..."`);
      console.error(`     or: bb-browser site github/issue-create ${COMMUNITY_REPO_SLUG} --title "[${name}] ..."`);
    }
    process.exit(1);
  }

  if (options.jq) {
    const { applyJq } = await import("../jq.js");
    const expr = options.jq.replace(/^\.data\./, '.');
    const results = applyJq(parsed, expr);
    for (const r of results) {
      console.log(typeof r === "string" ? r : JSON.stringify(r));
    }
  } else if (options.json) {
    console.log(JSON.stringify({ result: parsed }));
  } else {
    console.log(JSON.stringify(parsed, null, 2));
  }
}

// ── 入口 ────────────────────────────────────────────────────────

export async function siteCommand(
  args: string[],
  options: SiteOptions = {}
): Promise<void> {
  const subCommand = args[0];

  if (!subCommand || subCommand === "--help" || subCommand === "-h") {
    console.log(`bb-browser site - 网站 CLI 化（管理和运行 site adapter）

用法:
  bb-browser site list                      列出所有可用 adapter
  bb-browser site info <name>               查看 adapter 元信息
  bb-browser site recommend                 基于历史记录推荐 adapter
  bb-browser site search <query>            搜索 adapter
  bb-browser site <name> [args...]          运行 adapter（简写）
  bb-browser site run <name> [args...]      运行 adapter
  bb-browser site update                    更新社区 adapter 库 (git clone / fetch+merge)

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
报告问题: gh issue create --repo ${COMMUNITY_REPO_SLUG} --title "[adapter-name] 描述"
贡献社区: https://github.com/${COMMUNITY_REPO_SLUG}`);
    return;
  }

  switch (subCommand) {
    case "list":   await siteList(options); break;
    case "search":
      if (!args[1]) {
        if (options.json) {
          exitJsonError("site search: <query> is required.", { action: "bb-browser site list" });
        }
        console.error("[error] site search: <query> is required.");
        console.error("  Usage: bb-browser site search <query>");
        process.exit(1);
      }
      await siteSearch(args[1], options);
      break;
    case "info":
      if (!args[1]) {
        if (options.json) {
          exitJsonError("site info: <name> is required.", { action: "bb-browser site list" });
        }
        console.error("[error] site info: <name> is required.");
        console.error("  Usage: bb-browser site info <name>");
        process.exit(1);
      }
      await siteInfo(args[1], options);
      break;
    case "recommend":
      await siteRecommend(options);
      break;
    case "update":  siteUpdate(options); break;
    case "run":
      if (!args[1]) {
        if (options.json) {
          exitJsonError("site run: <name> is required.", { action: "bb-browser site list" });
        }
        console.error("[error] site run: <name> is required.");
        console.error("  Usage: bb-browser site run <name> [args...]");
        console.error("  Try: bb-browser site list");
        process.exit(1);
      }
      await siteRun(args[1], sliceAfter(options.rawArgs, args[1]) ?? args.slice(2), options);
      break;
    default:
      if (subCommand.includes("/")) {
        await siteRun(subCommand, sliceAfter(options.rawArgs, subCommand) ?? args.slice(1), options);
      } else {
        if (options.json) {
          exitJsonError(`site: unknown subcommand "${subCommand}".`, {
            action: "bb-browser site --help",
          });
        }
        console.error(`[error] site: unknown subcommand "${subCommand}".`);
        console.error("  Available: list, info, recommend, search, run, update");
        console.error("  Try: bb-browser site --help");
        process.exit(1);
      }
      break;
  }

  // 后台静默更新社区 adapter（`site update` 自己刚更新过，不再重复跑）
  startSilentUpdate(subCommand);
}
