/**
 * `bb-browser site update` 更新路径测试
 *
 * 回归背景（#120）：之前用 `git pull --ff-only`，pull 会按 `FETCH_HEAD` 推导合并
 * 目标；该文件出现重复/多个可合并条目时，git 报
 * `fatal: Cannot fast-forward to multiple branches.`（本机 12 次中 4 次 rc=128）。
 * 现在固定走显式 `git fetch origin <branch>` + `git merge --ff-only origin/<branch>`，
 * 并用跨进程锁把前后台的 git 更新串行化（并发 fetch 才是 FETCH_HEAD 重复的来源）。
 */
import { after, afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  acquireSiteUpdateLock,
  getSiteUpdatePullCommands,
  isSiteUpdateLockStale,
  parseSiteUpdateBranch,
  parseSiteUpdateLock,
  releaseSiteUpdateLock,
  runCommunitySitesUpdate,
  shouldSilentUpdate,
  STALE_SITE_UPDATE_LOCK_MS,
} from "../commands/site.js";

const DETACHED_HEAD_PATTERN = /Detached HEAD: 无法确定要更新的分支，请先 git checkout main/;

describe("getSiteUpdatePullCommands", () => {
  it("fetch 与 merge 的 argv 都显式指定 origin/<branch>", () => {
    assert.deepEqual(getSiteUpdatePullCommands("main"), {
      fetch: ["fetch", "origin", "main"],
      merge: ["merge", "--ff-only", "origin/main"],
    });
  });

  it("跟随当前分支，而不是写死 main", () => {
    assert.deepEqual(getSiteUpdatePullCommands("dev"), {
      fetch: ["fetch", "origin", "dev"],
      merge: ["merge", "--ff-only", "origin/dev"],
    });
  });

  it("不再出现 git pull（回归：pull 让 FETCH_HEAD 决定合并目标）", () => {
    const { fetch, merge } = getSiteUpdatePullCommands("main");
    assert.equal(fetch.includes("pull"), false);
    assert.equal(merge.includes("pull"), false);
  });
});

describe("parseSiteUpdateBranch", () => {
  it("取到分支名（rev-parse 输出带换行）", () => {
    assert.equal(parseSiteUpdateBranch("main\n"), "main");
    assert.equal(parseSiteUpdateBranch("  feature/x  "), "feature/x");
  });

  it("detached HEAD 时报明确错误", () => {
    assert.throws(() => parseSiteUpdateBranch("HEAD\n"), DETACHED_HEAD_PATTERN);
  });

  it("输出为空时报明确错误（仓库损坏或 git 异常）", () => {
    assert.throws(() => parseSiteUpdateBranch(""), DETACHED_HEAD_PATTERN);
    assert.throws(() => parseSiteUpdateBranch("\n"), DETACHED_HEAD_PATTERN);
  });
});

// ---- 子命令与后台更新 ----

describe("shouldSilentUpdate", () => {
  it("site update 自己刚更新过，不再触发后台更新", () => {
    assert.equal(shouldSilentUpdate("update"), false);
  });

  it("其它子命令仍然触发后台更新", () => {
    for (const sub of ["list", "search", "info", "recommend", "run", "reddit/thread"]) {
      assert.equal(shouldSilentUpdate(sub), true, sub);
    }
  });
});

// ---- 跨进程更新锁 ----

const lockDirs: string[] = [];

function tempLockPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "bb-site-lock-"));
  lockDirs.push(dir);
  return join(dir, "bb-sites.update.lock");
}

afterEach(() => {
  while (lockDirs.length) rmSync(lockDirs.pop()!, { recursive: true, force: true });
});

describe("parseSiteUpdateLock", () => {
  it("解析 pid 与创建时间", () => {
    assert.deepEqual(parseSiteUpdateLock('{"pid":123,"createdAt":456}'), {
      pid: 123,
      createdAt: 456,
    });
  });

  it("缺 createdAt 时补 0，pid 非法时返回 null", () => {
    assert.deepEqual(parseSiteUpdateLock('{"pid":7}'), { pid: 7, createdAt: 0 });
    assert.equal(parseSiteUpdateLock('{"createdAt":1}'), null);
    assert.equal(parseSiteUpdateLock("not json"), null);
    assert.equal(parseSiteUpdateLock(""), null);
  });
});

describe("isSiteUpdateLockStale", () => {
  const now = 1_800_000_000_000;

  it("mtime 超过 5 分钟算陈旧", () => {
    const lock = { pid: 1, createdAt: now };
    assert.equal(isSiteUpdateLockStale(lock, now - STALE_SITE_UPDATE_LOCK_MS - 1, now, () => true), true);
    assert.equal(isSiteUpdateLockStale(lock, now - 1000, now, () => true), false);
  });

  it("持有者进程已不存在算陈旧", () => {
    assert.equal(isSiteUpdateLockStale({ pid: 4242, createdAt: now }, now, now, () => false), true);
    assert.equal(isSiteUpdateLockStale({ pid: 4242, createdAt: now }, now, now, () => true), false);
  });

  it("mtime 未知（读不到锁文件）算陈旧", () => {
    assert.equal(isSiteUpdateLockStale(null, 0, now, () => true), true);
  });

  it("内容坏但 mtime 新鲜时不算陈旧（可能正在写）", () => {
    assert.equal(isSiteUpdateLockStale(null, now - 1000, now, () => true), false);
  });
});

describe("acquireSiteUpdateLock", () => {
  it("空闲时原子创建锁并写入 pid，release 后删除", () => {
    const lockPath = tempLockPath();
    const result = acquireSiteUpdateLock(lockPath, { pid: 4321, now: () => 999 });
    assert.equal(result.ok, true);
    assert.deepEqual(JSON.parse(readFileSync(lockPath, "utf8")), { pid: 4321, createdAt: 999 });
    if (result.ok) result.release();
    assert.equal(existsSync(lockPath), false);
  });

  it("被活锁占用时报错，且不动别人的锁", () => {
    const lockPath = tempLockPath();
    const first = acquireSiteUpdateLock(lockPath, { pid: 1111, now: () => 1 });
    assert.equal(first.ok, true);

    const second = acquireSiteUpdateLock(lockPath, { pid: 2222, isAlive: () => true });
    assert.equal(second.ok, false);
    assert.match(second.ok === false ? second.reason : "", /另一个 site update 正在运行（pid 1111）/);
    assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).pid, 1111);

    if (first.ok) first.release();
  });

  it("持有者 pid 不存在的陈旧锁会被接管", () => {
    const lockPath = tempLockPath();
    writeFileSync(lockPath, JSON.stringify({ pid: 999999, createdAt: 1 }));

    const result = acquireSiteUpdateLock(lockPath, {
      pid: 3333,
      isAlive: (pid) => pid === 3333,
    });
    assert.equal(result.ok, true);
    assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).pid, 3333);
    if (result.ok) result.release();
  });

  it("mtime 超过 5 分钟的陈旧锁会被接管", () => {
    const lockPath = tempLockPath();
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, createdAt: 1 }));
    const old = new Date(Date.now() - STALE_SITE_UPDATE_LOCK_MS - 60_000);
    utimesSync(lockPath, old, old);

    const result = acquireSiteUpdateLock(lockPath, { pid: 4444, isAlive: () => true });
    assert.equal(result.ok, true);
    assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).pid, 4444);
    if (result.ok) result.release();
  });

  it("坏内容但 mtime 新鲜时按冲突处理，不删锁", () => {
    const lockPath = tempLockPath();
    writeFileSync(lockPath, "{");

    const result = acquireSiteUpdateLock(lockPath, { pid: 5555 });
    assert.equal(result.ok, false);
    assert.equal(readFileSync(lockPath, "utf8"), "{");
  });

  it("release 可重复调用（锁已不存在不报错）", () => {
    const lockPath = tempLockPath();
    const result = acquireSiteUpdateLock(lockPath, { pid: 6666 });
    if (result.ok) result.release();
    releaseSiteUpdateLock(lockPath);
    assert.equal(existsSync(lockPath), false);
  });
});

// ---- 集成用例：真实 bare repo + clone，跑同样的 fetch + merge ----

const GIT_IDENTITY = [
  "-c", "user.name=bb-browser test",
  "-c", "user.email=test@example.com",
  "-c", "commit.gpgsign=false",
];

function runGit(args: string[], cwd: string) {
  return spawnSync("git", args, { cwd, encoding: "utf8" });
}

describe("site update 集成（临时 bare repo + clone）", () => {
  const hasGit = spawnSync("git", ["--version"], { encoding: "utf8" }).status === 0;
  const skip = hasGit ? false : "git 不可用";

  let root = "";
  let bareDir = "";
  let seedDir = "";
  let cloneDir = "";

  function git(args: string[], cwd: string): string {
    const result = runGit(args, cwd);
    assert.equal(
      result.status,
      0,
      `git ${args.join(" ")} 失败: ${result.stderr || result.stdout}`,
    );
    return (result.stdout ?? "").trim();
  }

  /** 在 seed 里提交一次并推到 bare，模拟上游 bb-sites 有新提交 */
  function commitUpstream(round: number): void {
    writeFileSync(join(seedDir, "sites.txt"), `v${round}\n`);
    git(["add", "-A"], seedDir);
    git([...GIT_IDENTITY, "commit", "-m", `upstream ${round}`], seedDir);
    git(["push", "origin", "main"], seedDir);
  }

  before(() => {
    if (skip) return;
    root = mkdtempSync(join(tmpdir(), "bb-site-update-"));
    bareDir = join(root, "origin.git");
    seedDir = join(root, "seed");
    cloneDir = join(root, "clone");

    git(["init", "--bare", bareDir], root);
    git(["symbolic-ref", "HEAD", "refs/heads/main"], bareDir);

    mkdirSync(seedDir);
    git(["init"], seedDir);
    git(["checkout", "-b", "main"], seedDir);
    writeFileSync(join(seedDir, "sites.txt"), "v0\n");
    git(["add", "-A"], seedDir);
    git([...GIT_IDENTITY, "commit", "-m", "init"], seedDir);
    git(["remote", "add", "origin", bareDir], seedDir);
    git(["push", "origin", "main"], seedDir);

    git(["clone", bareDir, cloneDir], root);
  });

  after(() => {
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("连续 10 次 fetch origin main + merge --ff-only origin/main 全部成功", { skip }, () => {
    const { fetch, merge } = getSiteUpdatePullCommands("main");
    const failures: string[] = [];

    for (let round = 1; round <= 10; round++) {
      commitUpstream(round);

      for (const argv of [fetch, merge]) {
        const result = runGit(argv, cloneDir);
        if (result.status !== 0) {
          failures.push(`第 ${round} 次 git ${argv.join(" ")}: rc=${result.status} ${result.stderr}`);
        }
      }

      assert.equal(
        readFileSync(join(cloneDir, "sites.txt"), "utf8").trim(),
        `v${round}`,
        `第 ${round} 次合并后内容未更新`,
      );
    }

    assert.deepEqual(failures, [], `失败的调用:\n${failures.join("\n")}`);
  });

  it("detached HEAD 的 clone 会被识别为无法确定分支", { skip }, () => {
    const detachedDir = join(root, "detached");
    git(["clone", bareDir, detachedDir], root);
    git(["checkout", "--detach", "HEAD"], detachedDir);

    const branchOutput = git(["rev-parse", "--abbrev-ref", "HEAD"], detachedDir);
    assert.equal(branchOutput, "HEAD");
    assert.throws(() => parseSiteUpdateBranch(branchOutput), DETACHED_HEAD_PATTERN);
  });

  it("runCommunitySitesUpdate 走同一套 fetch+merge，结束后释放锁", { skip }, () => {
    const lockPath = join(root, "runner.lock");
    const result = runCommunitySitesUpdate({ dir: cloneDir, lockPath });

    assert.equal(result?.branch, "main");
    assert.deepEqual(result?.commands, {
      fetch: ["fetch", "origin", "main"],
      merge: ["merge", "--ff-only", "origin/main"],
    });
    assert.equal(existsSync(lockPath), false);
  });

  it("锁被占用时前台抛错、后台静默跳过", { skip }, () => {
    const lockPath = join(root, "busy.lock");
    const held = acquireSiteUpdateLock(lockPath, { pid: process.pid });
    assert.equal(held.ok, true);

    assert.equal(runCommunitySitesUpdate({ silent: true, dir: cloneDir, lockPath }), null);
    assert.throws(
      () => runCommunitySitesUpdate({ dir: cloneDir, lockPath }),
      /另一个 site update 正在运行（pid \d+）/,
    );

    if (held.ok) held.release();
  });
});
