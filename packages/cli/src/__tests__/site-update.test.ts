/**
 * `bb-browser site update` 更新路径测试
 *
 * 回归背景（#120）：之前用 `git pull --ff-only`，pull 会按 `FETCH_HEAD` 推导合并
 * 目标；该文件出现重复/多个可合并条目时，git 报
 * `fatal: Cannot fast-forward to multiple branches.`（本机 12 次中 4 次 rc=128）。
 * FETCH_HEAD 重复的来源是「后台静默更新与前台更新并发 fetch」，所以：
 * - 前台固定走显式 `fetch origin <branch>` + `merge --ff-only origin/<branch>`；
 * - 后台恢复 detached、非阻塞，但改用 `pull --ff-only origin <branch>`（显式 refspec）；
 * - 前台遇到并发造成的本地锁冲突时等 300ms 重试一次。
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  GIT_LOCK_RETRY_DELAY_MS,
  getSilentUpdatePullArgs,
  getSiteUpdatePullCommands,
  isGitLockConflict,
  parseSiteUpdateBranch,
  runCommunitySitesUpdate,
  runGitWithLockRetry,
  shouldSilentUpdate,
  startSilentUpdate,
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

// ---- 后台静默更新 ----

describe("getSilentUpdatePullArgs", () => {
  it("用显式 refspec，即使并发写坏 FETCH_HEAD 也不影响前台", () => {
    assert.deepEqual(getSilentUpdatePullArgs("main"), ["pull", "--ff-only", "origin", "main"]);
    assert.deepEqual(getSilentUpdatePullArgs("dev"), ["pull", "--ff-only", "origin", "dev"]);
  });

  it("不再是裸 git pull", () => {
    assert.notDeepEqual(getSilentUpdatePullArgs("main"), ["pull", "--ff-only"]);
  });
});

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

describe("startSilentUpdate（dispatch 接入点）", () => {
  const dirs: string[] = [];

  function repoDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "bb-site-silent-"));
    dirs.push(dir);
    mkdirSync(join(dir, ".git"));
    return dir;
  }

  after(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it("subCommand=update 时不 spawn", () => {
    let spawned = 0;
    const started = startSilentUpdate("update", {
      dir: repoDir(),
      resolveBranch: () => "main",
      spawn: () => {
        spawned++;
        return { unref: () => {} };
      },
    });
    assert.equal(started, false);
    assert.equal(spawned, 0);
  });

  it("其它子命令 spawn 一次 detached 的 git pull origin <branch> 并立刻 unref", () => {
    const calls: Array<{ command: string; args: string[]; options: unknown }> = [];
    let unrefed = 0;
    const dir = repoDir();

    const started = startSilentUpdate("list", {
      dir,
      resolveBranch: () => "main",
      spawn: (command, args, options) => {
        calls.push({ command, args, options });
        return { unref: () => { unrefed++; } };
      },
    });

    assert.equal(started, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, "git");
    assert.deepEqual(calls[0].args, ["pull", "--ff-only", "origin", "main"]);
    assert.deepEqual(calls[0].options, { cwd: dir, stdio: "ignore", detached: true });
    assert.equal(unrefed, 1);
  });

  it("没有 .git 时不 spawn（还没 clone 过）", () => {
    let spawned = 0;
    const started = startSilentUpdate("list", {
      dir: mkdtempSync(join(tmpdir(), "bb-site-silent-nogit-")),
      resolveBranch: () => "main",
      spawn: () => {
        spawned++;
        return { unref: () => {} };
      },
    });
    assert.equal(started, false);
    assert.equal(spawned, 0);
  });

  it("detached HEAD（分支解析失败）时静默跳过", () => {
    let spawned = 0;
    const started = startSilentUpdate("list", {
      dir: repoDir(),
      resolveBranch: () => null,
      spawn: () => {
        spawned++;
        return { unref: () => {} };
      },
    });
    assert.equal(started, false);
    assert.equal(spawned, 0);
  });
});

// ---- 前台锁冲突重试 ----

describe("isGitLockConflict", () => {
  it("识别并发 git 的本地锁冲突", () => {
    assert.equal(
      isGitLockConflict("git fetch origin main 失败 (1): error: cannot lock ref 'refs/remotes/origin/main': Unable to create '.../main.lock': File exists."),
      true,
    );
    assert.equal(
      isGitLockConflict("error: Unable to create 'C:/x/.git/index.lock': File exists."),
      true,
    );
    assert.equal(
      isGitLockConflict("Another git process seems to be running in this repository"),
      true,
    );
  });

  it("网络 / 仓库错误不重试", () => {
    assert.equal(
      isGitLockConflict("git fetch origin main 失败 (128): fatal: 'https://x' does not appear to be a git repository"),
      false,
    );
    assert.equal(isGitLockConflict("Detached HEAD: 无法确定要更新的分支，请先 git checkout main"), false);
  });
});

describe("runGitWithLockRetry", () => {
  it("锁冲突等 300ms 重试一次后成功", () => {
    const sleeps: number[] = [];
    let calls = 0;
    const result = runGitWithLockRetry(["fetch", "origin", "main"], "/x", {
      run: () => {
        calls++;
        if (calls === 1) throw new Error("fatal: Unable to create '.../index.lock': File exists.");
        return "ok";
      },
      sleep: (ms) => sleeps.push(ms),
    });

    assert.equal(result, "ok");
    assert.equal(calls, 2);
    assert.deepEqual(sleeps, [GIT_LOCK_RETRY_DELAY_MS]);
  });

  it("非锁冲突原样抛出，不重试", () => {
    let calls = 0;
    assert.throws(
      () => runGitWithLockRetry(["fetch", "origin", "main"], "/x", {
        run: () => {
          calls++;
          throw new Error("git fetch origin main 失败 (128): fatal: not a git repository");
        },
        sleep: () => {},
      }),
      /git fetch origin main 失败 \(128\)/,
    );
    assert.equal(calls, 1);
  });

  it("重试仍失败时抛出第二次的错误（调用两次即止）", () => {
    let calls = 0;
    assert.throws(
      () => runGitWithLockRetry(["merge", "--ff-only", "origin/main"], "/x", {
        run: () => {
          calls++;
          throw new Error("error: cannot lock ref 'x'");
        },
        sleep: () => {},
      }),
      /cannot lock ref/,
    );
    assert.equal(calls, 2);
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

/** 起一个子进程，延迟一会儿删掉某个目录/文件（模拟「并发 git 释放了锁」） */
function removeLater(path: string, delayMs = 50): void {
  const code = `setTimeout(() => require("node:fs").rmSync(${JSON.stringify(path)}, { force: true }), ${delayMs});`;
  spawn(process.execPath, ["-e", code], { stdio: "ignore", detached: true }).unref();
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

  it("runCommunitySitesUpdate 走同一套 fetch+merge", { skip }, () => {
    const result = runCommunitySitesUpdate(cloneDir);
    assert.equal(result.branch, "main");
    assert.deepEqual(result.commands, {
      fetch: ["fetch", "origin", "main"],
      merge: ["merge", "--ff-only", "origin/main"],
    });
  });

  // 关键回归：后台 `git pull` 并发持有 ref 锁时，前台 fetch 仍能完成（#120）
  it("并发 ref 锁被释放后，前台 fetch 重试成功（不出现 Cannot fast-forward）", { skip }, () => {
    commitUpstream(101);
    const refLock = join(cloneDir, ".git", "refs", "remotes", "origin", "main.lock");
    mkdirSync(join(cloneDir, ".git", "refs", "remotes", "origin"), { recursive: true });
    writeFileSync(refLock, "held by a concurrent git pull");
    removeLater(refLock, 50);

    const result = runCommunitySitesUpdate(cloneDir);
    assert.equal(result.branch, "main");
    assert.equal(readFileSync(join(cloneDir, "sites.txt"), "utf8").trim(), "v101");
  });

  // 同一场景作用在 merge 上：并发 pull 持有 index.lock
  it("并发 index.lock 被释放后，前台 merge 重试成功", { skip }, () => {
    commitUpstream(102);
    const indexLock = join(cloneDir, ".git", "index.lock");
    writeFileSync(indexLock, "held by a concurrent git pull");
    removeLater(indexLock, 50);

    const result = runCommunitySitesUpdate(cloneDir);
    assert.equal(result.branch, "main");
    assert.equal(readFileSync(join(cloneDir, "sites.txt"), "utf8").trim(), "v102");
  });

  it("锁一直不释放时报错且带真实 argv", { skip }, () => {
    commitUpstream(103);
    const refLock = join(cloneDir, ".git", "refs", "remotes", "origin", "main.lock");
    mkdirSync(join(cloneDir, ".git", "refs", "remotes", "origin"), { recursive: true });
    writeFileSync(refLock, "stuck");

    try {
      assert.throws(
        () => runCommunitySitesUpdate(cloneDir),
        /git fetch origin main 失败/,
      );
    } finally {
      rmSync(refLock, { force: true });
    }
  });
});
