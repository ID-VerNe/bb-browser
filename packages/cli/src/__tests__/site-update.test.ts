/**
 * `bb-browser site update` 更新路径测试
 *
 * 回归背景（#120）：之前用 `git pull --ff-only`，pull 会按 `FETCH_HEAD` 推导合并
 * 目标；该文件出现重复/多个可合并条目时，git 报
 * `fatal: Cannot fast-forward to multiple branches.`（本机 12 次中 4 次 rc=128）。
 * 现在固定走显式 `git fetch origin <branch>` + `git merge --ff-only origin/<branch>`。
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getSiteUpdatePullCommands, parseSiteUpdateBranch } from "../commands/site.js";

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
});
