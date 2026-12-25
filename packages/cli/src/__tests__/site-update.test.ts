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
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CommunityRepoMigrationError,
  GIT_LOCK_RETRY_DELAY_MS,
  cloneCommunitySites,
  formatSourceMigration,
  getAdapterReportHint,
  getCommunityRepo,
  getCommunitySitesCloneArgs,
  getSilentUpdatePullArgs,
  getSiteUpdatePullCommands,
  isGitLockConflict,
  migrateCommunitySitesRemote,
  normalizeGitRemoteUrl,
  parseSiteUpdateBranch,
  planRemoteMigration,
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

// ---- 维护 fork 指向（#136）----
//
// 上游 `epiral/bb-sites` 已停更，维护 fork 是 `ID-VerNe/bb-sites`。CLI 里的功能
// 性入口（报错 reportHint、site update 源、star、guide）都要指到维护 fork；同时
// 用户本机 `~/.bb-browser/bb-sites` 的 origin 仍是旧源，`site update` 前要先迁移。

const MAINTAINED_REPO = "https://github.com/ID-VerNe/bb-sites.git";

describe("getAdapterReportHint", () => {
  it("报错提示指向维护 fork，不再指 epiral/bb-sites", () => {
    const hint = getAdapterReportHint("reddit/thread");
    assert.match(hint, /gh issue create --repo ID-VerNe\/bb-sites/);
    assert.match(hint, /bb-browser site github\/issue-create ID-VerNe\/bb-sites/);
    assert.equal(hint.includes("epiral/bb-sites"), false);
    assert.match(hint, /\[reddit\/thread\]/);
  });
});

describe("normalizeGitRemoteUrl", () => {
  it("https / 尾斜杠 / .git 后缀 / 大小写归一到同一个 key", () => {
    assert.equal(
      normalizeGitRemoteUrl("https://github.com/ID-VerNe/bb-sites.git"),
      "github.com/id-verne/bb-sites",
    );
    assert.equal(
      normalizeGitRemoteUrl("https://github.com/ID-VerNe/bb-sites"),
      "github.com/id-verne/bb-sites",
    );
    assert.equal(
      normalizeGitRemoteUrl("https://github.com/id-verne/BB-Sites.git/"),
      "github.com/id-verne/bb-sites",
    );
  });

  it("scp / ssh:// 与 https 视为同一个仓库（否则每次 update 都会白跑 set-url）", () => {
    const https = normalizeGitRemoteUrl(MAINTAINED_REPO);
    assert.equal(normalizeGitRemoteUrl("git@github.com:ID-VerNe/bb-sites.git"), https);
    assert.equal(normalizeGitRemoteUrl("ssh://git@github.com/ID-VerNe/bb-sites.git"), https);
  });

  it("SSH 带端口时端口属于 host，不并进 repo path", () => {
    assert.equal(
      normalizeGitRemoteUrl("ssh://git@github.com:22/ID-VerNe/bb-sites"),
      "github.com:22/id-verne/bb-sites",
    );
  });

  it("本地路径 / file:// 裸仓库归一化成 local:<path>（Windows 盘符不是 host）", () => {
    assert.equal(normalizeGitRemoteUrl("C:/tmp/a/bb-sites.git"), "local:c:/tmp/a/bb-sites");
    assert.equal(normalizeGitRemoteUrl("C:\\tmp\\a\\bb-sites"), "local:c:/tmp/a/bb-sites");
    assert.equal(normalizeGitRemoteUrl("/tmp/a/bb-sites.git"), "local:/tmp/a/bb-sites");
    assert.equal(normalizeGitRemoteUrl("file:///tmp/a/bb-sites.git"), "local:/tmp/a/bb-sites");
  });

  it("空串返回 null（读不到 origin，无法比较）", () => {
    assert.equal(normalizeGitRemoteUrl(""), null);
    assert.equal(normalizeGitRemoteUrl("   "), null);
  });
});

describe("planRemoteMigration", () => {
  it("旧源 epiral/bb-sites（https / ssh 形式）迁到维护 fork", () => {
    assert.deepEqual(planRemoteMigration("https://github.com/epiral/bb-sites.git"), {
      status: "legacy",
      args: ["remote", "set-url", "origin", MAINTAINED_REPO],
    });
    assert.deepEqual(planRemoteMigration("git@github.com:epiral/bb-sites.git"), {
      status: "legacy",
      args: ["remote", "set-url", "origin", MAINTAINED_REPO],
    });
  });

  it("已经指向维护 fork（任意 URL 形式）时不动 origin", () => {
    for (const url of [
      MAINTAINED_REPO,
      "https://github.com/ID-VerNe/bb-sites",
      "git@github.com:ID-VerNe/bb-sites.git",
      "ssh://git@github.com/ID-VerNe/bb-sites",
    ]) {
      assert.deepEqual(planRemoteMigration(url), { status: "already-target", args: null }, url);
    }
  });

  it("用户自有 fork / 企业镜像 / 带端口 ssh 一律保持不动，只给提示", () => {
    for (const url of [
      "git@github.com:someone/bb-sites.git",
      "https://github.com/acme/bb-sites.git",
      "https://git.corp.example.com/mirror/bb-sites.git",
      "ssh://git@git.corp.example.com:22/mirror/bb-sites.git",
      "C:/mirror/bb-sites.git",
    ]) {
      const decision = planRemoteMigration(url);
      assert.equal(decision.status, "other", url);
      assert.equal(decision.args, null, url);
      assert.match(decision.hint ?? "", /origin 不是旧上游 epiral\/bb-sites/, url);
      assert.match(decision.hint ?? "", /保持不动/, url);
      assert.ok((decision.hint ?? "").includes(url), url);
    }
  });

  it("没有 origin 时用 remote add（不是 set-url）", () => {
    assert.deepEqual(planRemoteMigration(""), {
      status: "missing-origin",
      args: ["remote", "add", "origin", MAINTAINED_REPO],
    });
  });

  it("BB_SITES_REPO 覆盖目标地址（旧源迁到自建镜像）", () => {
    const mirror = "https://git.corp.example.com/mirror/bb-sites.git";
    assert.deepEqual(planRemoteMigration("https://github.com/epiral/bb-sites.git", mirror), {
      status: "legacy",
      args: ["remote", "set-url", "origin", mirror],
    });
  });

  it("目标地址无法识别时不迁移", () => {
    const decision = planRemoteMigration("https://github.com/epiral/bb-sites.git", "   ");
    assert.equal(decision.args, null);
    assert.match(decision.hint ?? "", /保持不动/);
  });
});

describe("getCommunityRepo", () => {
  it("默认维护 fork", () => {
    assert.equal(getCommunityRepo({}), MAINTAINED_REPO);
    assert.equal(getCommunityRepo({ BB_SITES_REPO: "  " }), MAINTAINED_REPO);
  });

  it("BB_SITES_REPO 覆盖（企业镜像 / 自建源）", () => {
    assert.equal(
      getCommunityRepo({ BB_SITES_REPO: " https://git.corp.example.com/mirror/bb-sites.git " }),
      "https://git.corp.example.com/mirror/bb-sites.git",
    );
  });
});

describe("migrateCommunitySitesRemote（argv 与错误）", () => {
  it("已经指向维护 fork 时只读一次 origin，不跑 set-url", () => {
    const calls: string[][] = [];
    const result = migrateCommunitySitesRemote("/x", {
      run: (args) => {
        calls.push(args);
        return `${MAINTAINED_REPO}\n`;
      },
    });

    assert.equal(result.migrated, false);
    assert.equal(result.hint, undefined);
    assert.deepEqual(result.commands, []);
    assert.deepEqual(calls, [["remote", "get-url", "origin"]]);
  });

  it("旧上游 origin 迁移时返回执行过的 argv", () => {
    const calls: string[][] = [];
    const result = migrateCommunitySitesRemote("/x", {
      run: (args) => {
        calls.push(args);
        return args[1] === "get-url" ? "https://github.com/epiral/bb-sites.git\n" : "";
      },
    });

    assert.equal(result.migrated, true);
    assert.equal(result.previous, "https://github.com/epiral/bb-sites.git");
    assert.deepEqual(result.commands, [["remote", "set-url", "origin", MAINTAINED_REPO]]);
    assert.deepEqual(calls, [
      ["remote", "get-url", "origin"],
      ["remote", "set-url", "origin", MAINTAINED_REPO],
    ]);
  });

  it("非旧上游的 origin 不迁移、不报错，只返回提示", () => {
    const calls: string[][] = [];
    const result = migrateCommunitySitesRemote("/x", {
      run: (args) => {
        calls.push(args);
        return "git@github.com:someone/bb-sites.git\n";
      },
    });

    assert.equal(result.migrated, false);
    assert.deepEqual(result.commands, []);
    assert.deepEqual(calls, [["remote", "get-url", "origin"]]);
    assert.match(result.hint ?? "", /保持不动/);
  });

  it("set-url 失败时抛 CommunityRepoMigrationError 且带真实 argv", () => {
    const run = (args: string[]): string => {
      if (args[1] === "get-url") return "https://github.com/epiral/bb-sites.git\n";
      throw new Error(`git ${args.join(" ")} 失败 (128): error: could not set 'origin'`);
    };

    assert.throws(
      () => migrateCommunitySitesRemote("/x", { run }),
      (e: unknown) => {
        assert.ok(e instanceof CommunityRepoMigrationError);
        assert.deepEqual(e.args, ["remote", "set-url", "origin", MAINTAINED_REPO]);
        assert.match(e.message, /git remote set-url origin https:\/\/github\.com\/ID-VerNe\/bb-sites\.git 失败 \(128\)/);
        return true;
      },
    );
  });

  it("没有 origin 时「手动修复」提示复用的是 remote add（不是 set-url）", () => {
    const run = (args: string[]): string => {
      if (args[1] === "get-url") throw new Error("error: No such remote 'origin'");
      throw new Error(`git ${args.join(" ")} 失败 (128): fatal: not a git repository`);
    };

    assert.throws(
      () => migrateCommunitySitesRemote("/x", { run }),
      (e: unknown) => {
        assert.ok(e instanceof CommunityRepoMigrationError);
        assert.deepEqual(e.args, ["remote", "add", "origin", MAINTAINED_REPO]);
        return true;
      },
    );
  });
});

describe("formatSourceMigration", () => {
  it("迁移成功时给出 migrated / previous", () => {
    assert.deepEqual(
      formatSourceMigration({
        migrated: true,
        previous: "https://github.com/epiral/bb-sites.git",
        commands: [["remote", "set-url", "origin", MAINTAINED_REPO]],
      }),
      { migrated: true, previous: "https://github.com/epiral/bb-sites.git" },
    );
  });

  it("保持不动时带上提示", () => {
    assert.deepEqual(
      formatSourceMigration({
        migrated: false,
        previous: "git@github.com:someone/bb-sites.git",
        commands: [],
        hint: "origin 不是旧上游 epiral/bb-sites（当前 git@github.com:someone/bb-sites.git），保持不动",
      }),
      {
        migrated: false,
        previous: "git@github.com:someone/bb-sites.git",
        hint: "origin 不是旧上游 epiral/bb-sites（当前 git@github.com:someone/bb-sites.git），保持不动",
      },
    );
  });
});

describe("site update 源迁移集成（旧 bare → clone → 维护 fork bare）", () => {
  const hasGit = spawnSync("git", ["--version"], { encoding: "utf8" }).status === 0;
  const skip = hasGit ? false : "git 不可用";

  let root = "";
  let oldBare = "";
  let forkBare = "";
  let seedDir = "";
  let cloneDir = "";
  let ownClone = "";

  function git(args: string[], cwd: string): string {
    const result = runGit(args, cwd);
    assert.equal(
      result.status,
      0,
      `git ${args.join(" ")} 失败: ${result.stderr || result.stdout}`,
    );
    return (result.stdout ?? "").trim();
  }

  before(() => {
    if (skip) return;
    root = mkdtempSync(join(tmpdir(), "bb-site-migrate-"));
    oldBare = join(root, "old-epiral.git");
    forkBare = join(root, "maintained-fork.git");
    seedDir = join(root, "seed");
    cloneDir = join(root, "clone");
    ownClone = join(root, "own-fork-clone");

    for (const bare of [oldBare, forkBare]) {
      git(["init", "--bare", bare], root);
      git(["symbolic-ref", "HEAD", "refs/heads/main"], bare);
    }

    mkdirSync(seedDir);
    git(["init"], seedDir);
    git(["checkout", "-b", "main"], seedDir);
    writeFileSync(join(seedDir, "sites.txt"), "v0\n");
    git(["add", "-A"], seedDir);
    git([...GIT_IDENTITY, "commit", "-m", "init"], seedDir);
    git(["remote", "add", "origin", oldBare], seedDir);
    git(["remote", "add", "fork", forkBare], seedDir);
    git(["push", "origin", "main"], seedDir);
    git(["push", "fork", "main"], seedDir);

    // 维护 fork 比旧源多一次提交（模拟 reddit/xueqiu 等修复只在 fork 上）
    writeFileSync(join(seedDir, "sites.txt"), "v-fork\n");
    git(["add", "-A"], seedDir);
    git([...GIT_IDENTITY, "commit", "-m", "fork fix"], seedDir);
    git(["push", "fork", "main"], seedDir);

    git(["clone", oldBare, cloneDir], root);

    // 模拟「用户把自己的 fork / 企业镜像当 origin」：不是旧上游，不该被改写
    git(["clone", oldBare, ownClone], root);
    git(["remote", "set-url", "origin", forkBare], ownClone);
  });

  after(() => {
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 真实 GitHub 地址在离线测试里 fetch 不了，所以用 legacyUrl / targetUrl 注入本地 bare：
  // planRemoteMigration 的判定逻辑按归一化后的 host/owner/repo 比较，与真实 URL 等价。
  it("旧上游 origin 迁移后能拉到维护 fork 的新提交", { skip }, () => {
    assert.equal(git(["remote", "get-url", "origin"], cloneDir), oldBare);

    // 迁移前：旧源上没有 fork fix，ff 只能停在 v0
    runCommunitySitesUpdate(cloneDir);
    assert.equal(readFileSync(join(cloneDir, "sites.txt"), "utf8").trim(), "v0");

    const migration = migrateCommunitySitesRemote(cloneDir, {
      legacyUrl: oldBare,
      targetUrl: forkBare,
    });
    assert.equal(migration.migrated, true);
    assert.deepEqual(migration.commands, [["remote", "set-url", "origin", forkBare]]);
    assert.equal(git(["remote", "get-url", "origin"], cloneDir), forkBare);

    const updated = runCommunitySitesUpdate(cloneDir);
    assert.equal(updated.branch, "main");
    assert.equal(readFileSync(join(cloneDir, "sites.txt"), "utf8").trim(), "v-fork");
  });

  it("已经迁移过时再调用不会改 origin（不会反复 set-url）", { skip }, () => {
    const before = git(["remote", "get-url", "origin"], cloneDir);
    const migration = migrateCommunitySitesRemote(cloneDir, {
      legacyUrl: oldBare,
      targetUrl: forkBare,
    });
    assert.equal(migration.migrated, false);
    assert.deepEqual(migration.commands, []);
    assert.equal(git(["remote", "get-url", "origin"], cloneDir), before);
  });

  it("非旧上游的 origin 保持不动，更新仍走它自己的源", { skip }, () => {
    const before = git(["remote", "get-url", "origin"], ownClone);
    const migration = migrateCommunitySitesRemote(ownClone, { targetUrl: MAINTAINED_REPO });

    assert.equal(migration.migrated, false);
    assert.deepEqual(migration.commands, []);
    assert.match(migration.hint ?? "", /保持不动/);
    assert.equal(git(["remote", "get-url", "origin"], ownClone), before);

    const updated = runCommunitySitesUpdate(ownClone);
    assert.equal(updated.branch, "main");
    assert.equal(readFileSync(join(ownClone, "sites.txt"), "utf8").trim(), "v-fork");
  });
});

describe("cloneCommunitySites (no shell interpolation)", () => {
  it("passes git clone args via execFileSync argv with -- separator", () => {
    let capturedFile = "";
    let capturedArgs: readonly string[] = [];
    let capturedOptions: { stdio: "pipe" } | undefined;

    const repo = "https://example.com/$(id)/repo.git";
    const targetDir = "/tmp/dir with spaces/`uname`";

    assert.deepEqual(getCommunitySitesCloneArgs(repo, targetDir), [
      "clone",
      "--",
      repo,
      targetDir,
    ]);

    cloneCommunitySites(repo, targetDir, {
      execFile: (file, args, options) => {
        capturedFile = file;
        capturedArgs = args;
        capturedOptions = options;
      },
    });

    assert.equal(capturedFile, "git");
    assert.deepEqual(capturedArgs, ["clone", "--", repo, targetDir]);
    assert.deepEqual(capturedOptions, { stdio: "pipe" });
  });

  const hasGit = spawnSync("git", ["--version"], { encoding: "utf8" }).status === 0;
  const skip = hasGit ? false : "git 不可用";

  it("clones into a path containing spaces and shell metacharacters without invoking a shell", { skip }, () => {
    const root = mkdtempSync(join(tmpdir(), "bb-site-clone-safe-"));
    try {
      const bare = join(root, "repo.git");
      const seed = join(root, "seed");
      const marker = join(root, "pwned");
      const target = join(root, `target $(touch ${marker})`);

      runGit(["init", "--bare", bare], root);
      runGit(["symbolic-ref", "HEAD", "refs/heads/main"], bare);

      mkdirSync(seed);
      runGit(["init"], seed);
      runGit(["checkout", "-b", "main"], seed);
      writeFileSync(join(seed, "hello.txt"), "ok\n");
      runGit(["add", "-A"], seed);
      runGit([...GIT_IDENTITY, "commit", "-m", "init"], seed);
      runGit(["remote", "add", "origin", bare], seed);
      runGit(["push", "origin", "main"], seed);

      cloneCommunitySites(bare, target);

      assert.equal(readFileSync(join(target, "hello.txt"), "utf8").trim(), "ok");
      assert.equal(
        existsSync(marker),
        false,
        "shell metacharacters in clone target path must not execute",
      );
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});
